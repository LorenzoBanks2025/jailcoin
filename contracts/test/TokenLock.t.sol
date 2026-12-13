// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {JailCoin} from "../JailCoin.sol";
import {JAILTokenLock} from "../JAILTokenLock.sol";

interface Vm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert() external;
    function expectRevert(bytes calldata data) external;
    function expectRevert(bytes4 selector) external;
}

contract TokenLockTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant COIN = 1e18;

    JailCoin private token;
    JAILTokenLock private locker;

    address private constant ALICE = address(0xA11CE);
    address private constant STRANGER = address(0xBAD);

    function setUp() public {
        token = new JailCoin("JailCoin", "JAIL", 10 ** 30, address(this));
        token.grantRole(token.MINTER_ROLE(), address(this));
        token.mintAndAnchor(ALICE, 100 * COIN, bytes32(0), bytes32(0), bytes32(0), 1);
        locker = new JAILTokenLock(address(token));

        vm.prank(ALICE);
        token.approve(address(locker), type(uint256).max);
    }

    function _lock(uint256 amount, uint256 unlockAt) private returns (uint256 id) {
        vm.prank(ALICE);
        id = locker.lock(amount, unlockAt);
    }

    function test_lockRecordsTheHolderAndPullsTheCoins() public {
        uint256 id = _lock(40 * COIN, block.timestamp + 30 days);

        JAILTokenLock.Lock memory l = locker.lockOf(id);
        assertEq(l.owner, ALICE);
        assertEq(l.amount, 40 * COIN);
        assertEq(uint256(l.start), block.timestamp);
        assertEq(uint256(l.unlockAt), block.timestamp + 30 days);
        assertFalse(l.released);

        assertEq(token.balanceOf(ALICE), 60 * COIN);
        assertEq(token.balanceOf(address(locker)), 40 * COIN);
        assertEq(id, 1);
    }

    function test_lockInThePastReverts() public {
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(JAILTokenLock.UnlockInPast.selector, block.timestamp));
        locker.lock(1 * COIN, block.timestamp);
    }

    function test_lockZeroReverts() public {
        vm.prank(ALICE);
        vm.expectRevert(JAILTokenLock.ZeroAmount.selector);
        locker.lock(0, block.timestamp + 1 days);
    }

    function test_earlyReleaseReverts() public {
        uint256 id = _lock(40 * COIN, block.timestamp + 30 days);

        vm.prank(ALICE);
        vm.expectRevert();
        locker.release(id);

        assertEq(token.balanceOf(ALICE), 60 * COIN);
        assertFalse(locker.lockOf(id).released);
    }

    function test_outsiderCannotRelease() public {
        uint256 id = _lock(40 * COIN, block.timestamp + 30 days);
        vm.warp(block.timestamp + 31 days);

        vm.prank(STRANGER);
        vm.expectRevert(JAILTokenLock.NotOwner.selector);
        locker.release(id);

        assertEq(token.balanceOf(address(locker)), 40 * COIN);
    }

    function test_releaseReturnsTheAmountExactly() public {
        uint256 amount = 40 * COIN;
        uint256 id = _lock(amount, block.timestamp + 30 days);

        vm.warp(block.timestamp + 30 days);

        vm.prank(ALICE);
        uint256 released = locker.release(id);

        assertEq(released, amount);
        assertEq(token.balanceOf(ALICE), 100 * COIN);
        assertEq(token.balanceOf(address(locker)), 0);
        assertTrue(locker.lockOf(id).released);
    }

    function test_cannotReleaseTwice() public {
        uint256 id = _lock(40 * COIN, block.timestamp + 30 days);
        vm.warp(block.timestamp + 30 days);

        vm.prank(ALICE);
        locker.release(id);

        vm.prank(ALICE);
        vm.expectRevert(JAILTokenLock.AlreadyReleased.selector);
        locker.release(id);
    }

    // --- helpers -------------------------------------------------------------

    function assertEq(uint256 a, uint256 b) internal pure {
        require(a == b, "values are not equal");
    }

    function assertEq(address a, address b) internal pure {
        require(a == b, "addresses are not equal");
    }

    function assertTrue(bool v) internal pure {
        require(v, "value is not true");
    }

    function assertFalse(bool v) internal pure {
        require(!v, "value is not false");
    }
}
