// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Pausable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title JailCoin
/// @notice A plain ERC-20. The only way to create coins is mintAndAnchor, which also
///         writes a fingerprint of the scrape block that caused the mint.
/// @dev No tax, no blacklist, no rebase, no owner mint. Batch mint only, one per block.
///      A holder may burn their own coins, and may let another address burn with an allowance.
///      Burns go through _update, so a paused token cannot be burned. There is no admin burn.
contract JailCoin is ERC20, ERC20Burnable, ERC20Pausable, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice Most coins that may be minted in one UTC day. A second limit on top of the ledger.
    uint256 public dailyMintCap;
    /// @notice Coins minted in the current UTC day.
    uint256 public mintedToday;
    /// @notice The UTC day number (block.timestamp / 1 days) that mintedToday belongs to.
    uint256 public mintDay;

    /// @notice Emitted by every mint. The permanent record that a block existed.
    event BlockAnchored(
        bytes32 indexed rosterRoot,
        bytes32 indexed mintRoot,
        bytes32 prevRoot,
        uint32 rosterCount,
        uint256 mintedNow,
        uint256 supplyAfter
    );

    /// @notice Emitted when the daily cap changes.
    event DailyMintCapSet(uint256 cap, address indexed by);

    error ZeroAmount();
    error CapExceeded(uint256 requested, uint256 allowed);
    error ZeroAddress();

    /// @param name_ ERC-20 name.
    /// @param symbol_ ERC-20 symbol.
    /// @param dailyMintCap_ Most coins mintable in one day.
    /// @param admin Address that gets DEFAULT_ADMIN_ROLE and PAUSER_ROLE.
    constructor(string memory name_, string memory symbol_, uint256 dailyMintCap_, address admin) ERC20(name_, symbol_) {
        if (admin == address(0)) revert ZeroAddress();
        dailyMintCap = dailyMintCap_;
        mintDay = _today();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    /// @notice Mint a batch of coins and record the anchor of the block that earned them.
    /// @param to The address that receives the coins.
    /// @param amount How many whole coins to mint. Must be no more than the daily cap.
    /// @param rosterRoot Merkle root of the scraped roster for this block.
    /// @param mintRoot Merkle root of the mint records for this block.
    /// @param prevRoot Mint root of the previous block, or zero for the first block.
    /// @param rosterCount How many roster rows the block held.
    function mintAndAnchor(
        address to,
        uint256 amount,
        bytes32 rosterRoot,
        bytes32 mintRoot,
        bytes32 prevRoot,
        uint32 rosterCount
    ) external onlyRole(MINTER_ROLE) whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();

        uint256 day = _today();
        if (day != mintDay) {
            mintDay = day;
            mintedToday = 0;
        }
        if (amount > dailyMintCap || mintedToday + amount > dailyMintCap) {
            revert CapExceeded(amount, dailyMintCap - mintedToday);
        }

        mintedToday += amount;
        _mint(to, amount);
        emit BlockAnchored(rosterRoot, mintRoot, prevRoot, rosterCount, amount, totalSupply());
    }

    /// @notice Set the daily mint cap. Only the admin role can call this.
    /// @param cap The new cap, in whole coins.
    function setDailyMintCap(uint256 cap) external onlyRole(DEFAULT_ADMIN_ROLE) {
        dailyMintCap = cap;
        emit DailyMintCapSet(cap, msg.sender);
    }

    /// @notice Stop every mint and every transfer. Only the pauser role can call this.
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @notice Start mints and transfers again. Only the pauser role can call this.
    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _today() private view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// @dev Required by ERC20 and ERC20Pausable: the pause check sits in _update.
    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Pausable) {
        super._update(from, to, value);
    }
}
