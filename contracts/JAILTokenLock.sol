// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title JAILTokenLock
/// @notice A holder locks coins until a date, then takes them back. Design document §10.6.
/// @dev Each lock records owner, amount, start, unlockAt and an id. The coins move into this
///      contract, so a lock is real: the holder cannot spend them while the lock is open.
///      A lock is not transferable. There is no admin release and no early release.
contract JAILTokenLock {
    using SafeERC20 for IERC20;

    struct Lock {
        address owner;
        uint256 amount;
        uint64 start;
        uint64 unlockAt;
        bool released;
    }

    IERC20 public immutable jail;

    mapping(uint256 => Lock) private locks;
    mapping(address => uint256[]) private idsOf;

    /// @notice Id of the next lock. Ids start at 1 so 0 means "no lock".
    uint256 public nextId = 1;

    event Locked(uint256 indexed id, address indexed owner, uint256 amount, uint64 unlockAt);
    event Released(uint256 indexed id, address indexed owner, uint256 amount);

    error ZeroAmount();
    error ZeroAddress();
    error UnlockInPast(uint64 unlockAt);
    error LockUnknown();
    error NotOwner();
    error StillLocked(uint64 unlockAt);
    error AlreadyReleased();

    constructor(address jail_) {
        if (jail_ == address(0)) revert ZeroAddress();
        jail = IERC20(jail_);
    }

    /// @notice Lock coins until unlockAt. The caller needs an allowance for this contract.
    /// @param amount Base units of JAIL.
    /// @param unlockAt Unix timestamp when release becomes possible.
    function lock(uint256 amount, uint256 unlockAt) external returns (uint256 id) {
        if (amount == 0) revert ZeroAmount();
        if (unlockAt <= block.timestamp) revert UnlockInPast(uint64(unlockAt));

        id = nextId++;
        locks[id] = Lock({
            owner: msg.sender,
            amount: amount,
            start: uint64(block.timestamp),
            unlockAt: uint64(unlockAt),
            released: false
        });
        idsOf[msg.sender].push(id);

        jail.safeTransferFrom(msg.sender, address(this), amount);

        emit Locked(id, msg.sender, amount, uint64(unlockAt));
    }

    /// @notice Take the coins back after unlockAt. Only the owner can release.
    function release(uint256 id) external returns (uint256 amount) {
        Lock storage l = locks[id];
        if (l.owner == address(0)) revert LockUnknown();
        if (l.owner != msg.sender) revert NotOwner();
        if (l.released) revert AlreadyReleased();
        if (block.timestamp < l.unlockAt) revert StillLocked(l.unlockAt);

        l.released = true;
        amount = l.amount;

        jail.safeTransfer(msg.sender, amount);

        emit Released(id, msg.sender, amount);
    }

    /// @notice One lock, or a zeroed record when the id is unknown.
    function lockOf(uint256 id) external view returns (Lock memory) {
        return locks[id];
    }

    /// @notice Every lock id that belongs to one address.
    function locksOf(address owner) external view returns (uint256[] memory) {
        return idsOf[owner];
    }
}
