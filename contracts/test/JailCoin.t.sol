// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {JailCoin} from "../JailCoin.sol";

/// @dev The small part of the Foundry cheatcode interface these tests use. Declared here so the
///      suite needs no forge-std install: `forge test` works with node_modules only.
interface Vm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert() external;
    function expectRevert(bytes calldata data) external;
    function expectRevert(bytes4 selector) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData, address emitter)
        external;
}

contract JailCoinTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 private constant ROSTER = keccak256("roster-2026-12-13");
    bytes32 private constant MINTS = keccak256("mints-2026-12-13");
    bytes32 private constant PREV = bytes32(0);
    uint32 private constant ROWS = 100;

    // Same signature as JailCoin.BlockAnchored, so expectEmit can match the real log.
    event BlockAnchored(
        bytes32 indexed rosterRoot,
        bytes32 indexed mintRoot,
        bytes32 prevRoot,
        uint32 rosterCount,
        uint256 mintedNow,
        uint256 supplyAfter
    );

    JailCoin private token;
    address private constant ADMIN = address(0xA11CE);
    address private constant MINTER = address(0xB0B);
    address private constant HOLDER = address(0xCAFE);

    function setUp() public {
        // The test contract deploys, so it holds the admin roles. It hands ADMIN the same
        // roles, so the tests can prank as a separate admin address.
        token = new JailCoin("JailCoin", "JAIL", 500, address(this));
        token.grantRole(token.DEFAULT_ADMIN_ROLE(), ADMIN);
        token.grantRole(token.PAUSER_ROLE(), ADMIN);
        token.grantRole(token.MINTER_ROLE(), MINTER);
    }

    function _mint(address to, uint256 amount) private {
        vm.prank(MINTER);
        token.mintAndAnchor(to, amount, ROSTER, MINTS, PREV, ROWS);
    }

    // --- mint authority -----------------------------------------------------

    function test_onlyMinterCanMint() public {
        vm.prank(HOLDER);
        vm.expectRevert();
        token.mintAndAnchor(HOLDER, 1, ROSTER, MINTS, PREV, ROWS);
        assertEq(token.totalSupply(), 0);
    }

    function test_mintToZeroAddressReverts() public {
        vm.prank(MINTER);
        vm.expectRevert(JailCoin.ZeroAddress.selector);
        token.mintAndAnchor(address(0), 1, ROSTER, MINTS, PREV, ROWS);
    }

    function test_zeroAmountReverts() public {
        vm.prank(MINTER);
        vm.expectRevert(JailCoin.ZeroAmount.selector);
        token.mintAndAnchor(HOLDER, 0, ROSTER, MINTS, PREV, ROWS);
    }

    // --- daily cap ----------------------------------------------------------

    function test_mintAboveDailyCapReverts() public {
        vm.prank(MINTER);
        vm.expectRevert(abi.encodeWithSelector(JailCoin.CapExceeded.selector, 501, 500));
        token.mintAndAnchor(HOLDER, 501, ROSTER, MINTS, PREV, ROWS);
        assertEq(token.totalSupply(), 0);
    }

    function test_mintUpToCapSucceedsAndNextCoinReverts() public {
        _mint(HOLDER, 300);
        _mint(HOLDER, 200);
        assertEq(token.totalSupply(), 500);
        assertEq(token.mintedToday(), 500);

        vm.prank(MINTER);
        vm.expectRevert(abi.encodeWithSelector(JailCoin.CapExceeded.selector, 1, 0));
        token.mintAndAnchor(HOLDER, 1, ROSTER, MINTS, PREV, ROWS);
        assertEq(token.totalSupply(), 500);
    }

    function test_capResetsOnNextUtcDay() public {
        _mint(HOLDER, 500);

        vm.prank(MINTER);
        vm.expectRevert();
        token.mintAndAnchor(HOLDER, 1, ROSTER, MINTS, PREV, ROWS);

        vm.warp(block.timestamp + 1 days);
        _mint(HOLDER, 1);
        assertEq(token.mintedToday(), 1);
        assertEq(token.totalSupply(), 501);
    }

    function test_setDailyMintCapIsAdminOnly() public {
        vm.prank(HOLDER);
        vm.expectRevert();
        token.setDailyMintCap(10);

        vm.prank(ADMIN);
        token.setDailyMintCap(10);
        assertEq(token.dailyMintCap(), 10);
    }

    // --- pause --------------------------------------------------------------

    function test_pauseBlocksMintAndTransfer() public {
        _mint(HOLDER, 100);

        vm.prank(ADMIN);
        token.pause();

        vm.prank(MINTER);
        vm.expectRevert();
        token.mintAndAnchor(HOLDER, 1, ROSTER, MINTS, PREV, ROWS);

        vm.prank(HOLDER);
        vm.expectRevert();
        token.transfer(address(0xBEEF), 1);

        // a burn goes through _update, so the pause stops it too
        vm.prank(HOLDER);
        vm.expectRevert();
        token.burn(1);

        assertEq(token.totalSupply(), 100);
    }

    function test_unpauseRestoresMintAndTransfer() public {
        _mint(HOLDER, 100);
        vm.prank(ADMIN);
        token.pause();
        vm.prank(ADMIN);
        token.unpause();

        _mint(HOLDER, 1);

        vm.prank(HOLDER);
        token.transfer(address(0xBEEF), 1);

        assertEq(token.totalSupply(), 101);
        assertEq(token.balanceOf(address(0xBEEF)), 1);
    }

    function test_onlyPauserCanPause() public {
        vm.prank(HOLDER);
        vm.expectRevert();
        token.pause();
        assertFalse(token.paused());
    }

    // --- burning ------------------------------------------------------------

    function test_holderCanBurnAndSupplyDrops() public {
        _mint(HOLDER, 100);

        vm.prank(HOLDER);
        token.burn(40);

        assertEq(token.totalSupply(), 60);
        assertEq(token.balanceOf(HOLDER), 60);
    }

    function test_nonHolderCannotBurnAnotherWallet() public {
        _mint(HOLDER, 100);

        vm.prank(address(0xBAD));
        vm.expectRevert();
        token.burnFrom(HOLDER, 1);

        assertEq(token.totalSupply(), 100);
        assertEq(token.balanceOf(HOLDER), 100);
    }

    function test_allowanceHolderCanBurnFromWithApproval() public {
        _mint(HOLDER, 100);

        vm.prank(HOLDER);
        token.approve(address(0xBAD), 10);

        vm.prank(address(0xBAD));
        token.burnFrom(HOLDER, 10);

        assertEq(token.totalSupply(), 90);
        assertEq(token.balanceOf(HOLDER), 90);
    }

    // --- anchor event -------------------------------------------------------

    function test_blockAnchoredCarriesRootsAndSupplyAfter() public {
        _mint(HOLDER, 7);

        vm.expectEmit(true, true, true, true, address(token));
        emit BlockAnchored(ROSTER, MINTS, PREV, ROWS, 12, 19);
        _mint(HOLDER, 12);
    }

    // --- helpers ------------------------------------------------------------

    function assertEq(uint256 a, uint256 b) internal pure {
        require(a == b, "values are not equal");
    }

    function assertFalse(bool v) internal pure {
        require(!v, "value is not false");
    }
}
