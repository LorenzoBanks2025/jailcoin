// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title JAILStaking
/// @notice Stake JAIL, wait out the unstaking period, take the coins back with a reward.
/// @dev Rewards are paid only from coins that were given to this contract by fundRewards.
///      The principal is never spent: a payout can never take the balance below totalPrincipal.
///      There is no mint here, so staking can never create unbacked coins (design document §10.4).
contract JAILStaking is AccessControl, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice One staking position (§10.6 style record: owner, amount, start, unlock, id).
    struct Position {
        address owner;
        uint256 amount;
        uint64 start;
        uint64 unlockAt;
        bool requested;
        bool closed;
        uint256 rewardPerTokenPaid;
    }

    /// @notice The token that is staked. It must be the JAIL ERC-20.
    IERC20 public immutable jail;

    /// @notice Reward per second, in token base units, shared by all stakers.
    uint256 public rewardRate;
    /// @notice Reward per staked token, scaled by 1e18, at lastUpdate.
    uint256 public rewardPerTokenStored;
    /// @notice Timestamp of the last reward accrual.
    uint256 public lastUpdate;
    /// @notice Sum of every open position.
    uint256 public totalStaked;
    /// @notice Sum of every open position. Never spent on rewards.
    uint256 public totalPrincipal;
    /// @notice How long a staker waits between requestUnstake and withdraw.
    uint256 public unstakingPeriod = 7 days;
    /// @notice Id of the next position. Ids start at 1 so 0 means "no position".
    uint256 public nextId = 1;

    mapping(uint256 => Position) private positions;
    mapping(address => uint256[]) private idsOf;

    event Staked(uint256 indexed id, address indexed owner, uint256 amount);
    event UnstakeRequested(uint256 indexed id, address indexed owner, uint64 unlockAt);
    event Withdrawn(uint256 indexed id, address indexed owner, uint256 amount, uint256 reward);
    event RewardsFunded(address indexed from, uint256 amount);
    event RewardRateSet(uint256 rate, address indexed by);
    event UnstakingPeriodSet(uint256 seconds_, address indexed by);
    event RewardPaidShort(uint256 indexed id, uint256 owed, uint256 paid);

    error ZeroAmount();
    error ZeroAddress();
    error NoPosition();
    error NotOwner();
    error AlreadyRequested();
    error NotRequested();
    error StillLocked(uint64 unlockAt);
    error Closed();
    error NothingToFund();
    error RateTooHigh();

    constructor(address jail_, address admin) {
        if (jail_ == address(0) || admin == address(0)) revert ZeroAddress();
        jail = IERC20(jail_);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        lastUpdate = block.timestamp;
    }

    // --- views ---------------------------------------------------------------

    /// @notice Reward per staked token so far, scaled by 1e18.
    function rewardPerToken() public view returns (uint256) {
        if (totalStaked == 0) return rewardPerTokenStored;
        return rewardPerTokenStored + ((block.timestamp - lastUpdate) * rewardRate * 1e18) / totalStaked;
    }

    /// @notice Coins in this contract that are not principal, so they may be paid as rewards.
    function availableRewards() public view returns (uint256) {
        uint256 balance = jail.balanceOf(address(this));
        return balance > totalPrincipal ? balance - totalPrincipal : 0;
    }

    /// @notice One position, or a zeroed record when the id is unknown.
    function position(uint256 id) external view returns (Position memory) {
        return positions[id];
    }

    /// @notice Every position id that belongs to one address.
    function positionsOf(address owner) external view returns (uint256[] memory) {
        return idsOf[owner];
    }

    /// @notice The reward this position would pay if it were withdrawn now.
    function earned(uint256 id) public view returns (uint256) {
        Position storage p = positions[id];
        if (p.owner == address(0)) return 0;
        return (p.amount * (rewardPerToken() - p.rewardPerTokenPaid)) / 1e18;
    }

    // --- staking -------------------------------------------------------------

    /// @notice Stake coins. The caller needs an allowance for this contract first.
    function stake(uint256 amount) external whenNotPaused returns (uint256 id) {
        if (amount == 0) revert ZeroAmount();
        _updateReward();

        uint256 id_ = nextId++;
        positions[id_] = Position({
            owner: msg.sender,
            amount: amount,
            start: uint64(block.timestamp),
            unlockAt: 0,
            requested: false,
            closed: false,
            rewardPerTokenPaid: rewardPerTokenStored
        });
        idsOf[msg.sender].push(id_);

        totalStaked += amount;
        totalPrincipal += amount;
        jail.safeTransferFrom(msg.sender, address(this), amount);

        emit Staked(id_, msg.sender, amount);
        return id_;
    }

    /// @notice Start the unstaking period for a position.
    function requestUnstake(uint256 id) external {
        Position storage p = _owned(id);
        if (p.closed) revert Closed();
        if (p.requested) revert AlreadyRequested();
        p.requested = true;
        p.unlockAt = uint64(block.timestamp + unstakingPeriod);
        emit UnstakeRequested(id, msg.sender, p.unlockAt);
    }

    /// @notice Take the principal and the reward after the unstaking period.
    function withdraw(uint256 id) external whenNotPaused returns (uint256 amount, uint256 reward) {
        Position storage p = _owned(id);
        if (p.closed) revert Closed();
        if (!p.requested) revert NotRequested();
        if (block.timestamp < p.unlockAt) revert StillLocked(p.unlockAt);

        _updateReward();

        amount = p.amount;
        uint256 owed = (p.amount * (rewardPerTokenStored - p.rewardPerTokenPaid)) / 1e18;

        // The contract never pays more than the coins that were funded for rewards. The pool is
        // read before the principal leaves totalPrincipal, so this position's own coins never
        // count as reward money.
        uint256 pool = availableRewards();
        reward = owed > pool ? pool : owed;
        if (reward < owed) emit RewardPaidShort(id, owed, reward);

        p.closed = true;
        totalStaked -= amount;
        totalPrincipal -= amount;

        jail.safeTransfer(msg.sender, amount + reward);
        emit Withdrawn(id, msg.sender, amount, reward);
    }

    // --- reward pool ---------------------------------------------------------

    /// @notice Put coins into the reward pool. The caller needs an allowance.
    function fundRewards(uint256 amount) external {
        if (amount == 0) revert NothingToFund();
        jail.safeTransferFrom(msg.sender, address(this), amount);
        emit RewardsFunded(msg.sender, amount);
    }

    // --- admin ---------------------------------------------------------------

    /// @notice Coins per second that the whole pool pays out, in base units.
    function setRewardRate(uint256 rate) external onlyRole(DEFAULT_ADMIN_ROLE) {
        // A rate above the funded pool is allowed, but the cap at payout still holds.
        _updateReward();
        rewardRate = rate;
        emit RewardRateSet(rate, msg.sender);
    }

    /// @notice How long a staker waits before the principal can leave.
    function setUnstakingPeriod(uint256 seconds_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        unstakingPeriod = seconds_;
        emit UnstakingPeriodSet(seconds_, msg.sender);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // --- internals -----------------------------------------------------------

    function _owned(uint256 id) private view returns (Position storage p) {
        p = positions[id];
        if (p.owner == address(0)) revert NoPosition();
        if (p.owner != msg.sender) revert NotOwner();
    }

    function _updateReward() private {
        rewardPerTokenStored = rewardPerToken();
        lastUpdate = block.timestamp;
    }
}
