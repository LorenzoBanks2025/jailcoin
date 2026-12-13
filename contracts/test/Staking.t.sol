// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {JailCoin} from "../JailCoin.sol";
import {JAILStaking} from "../JAILStaking.sol";

interface Vm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
}

contract StakingTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant COIN = 1e18;

    JailCoin private token;
    JAILStaking private staking;

    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant STRANGER = address(0xBAD);

    function setUp() public {
        token = new JailCoin("JailCoin", "JAIL", 10 ** 30, address(this));
        token.grantRole(token.MINTER_ROLE(), address(this));
        staking = new JAILStaking(address(token), address(this));

        _mint(ALICE, 1_000 * COIN);
        _mint(BOB, 1_000 * COIN);

        vm.prank(ALICE);
        token.approve(address(staking), type(uint256).max);
        vm.prank(BOB);
        token.approve(address(staking), type(uint256).max);
    }

    function _mint(address to, uint256 amount) private {
        token.mintAndAnchor(to, amount, bytes32(0), bytes32(0), bytes32(0), 1);
    }

    function _stake(address who, uint256 amount) private returns (uint256 id) {
        vm.prank(who);
        id = staking.stake(amount);
    }

    // --- staking -------------------------------------------------------------

    function test_stakeRecordsPosition() public {
        uint256 id = _stake(ALICE, 100 * COIN);

        JAILStaking.Position memory p = staking.position(id);
        assertEq(p.owner, ALICE);
        assertEq(p.amount, 100 * COIN);
        assertEq(uint256(p.start), block.timestamp);
        assertEq(uint256(p.unlockAt), 0);
        assertFalse(p.requested);
        assertFalse(p.closed);
        assertEq(id, 1);
    }

    function test_stakePullsTokensAndTracksTotals() public {
        _stake(ALICE, 100 * COIN);

        assertEq(token.balanceOf(ALICE), 900 * COIN);
        assertEq(token.balanceOf(address(staking)), 100 * COIN);
        assertEq(staking.totalStaked(), 100 * COIN);
        assertEq(staking.totalPrincipal(), 100 * COIN);
    }

    function test_stakeZeroReverts() public {
        vm.prank(ALICE);
        vm.expectRevert(JAILStaking.ZeroAmount.selector);
        staking.stake(0);
    }

    // --- unstaking -----------------------------------------------------------

    function test_withdrawBeforeRequestReverts() public {
        uint256 id = _stake(ALICE, 100 * COIN);

        vm.prank(ALICE);
        vm.expectRevert(JAILStaking.NotRequested.selector);
        staking.withdraw(id);
    }

    function test_withdrawBeforeUnlockReverts() public {
        uint256 id = _stake(ALICE, 100 * COIN);

        vm.prank(ALICE);
        staking.requestUnstake(id);

        vm.warp(block.timestamp + 1 days);
        vm.prank(ALICE);
        vm.expectRevert();
        staking.withdraw(id);

        assertEq(staking.totalPrincipal(), 100 * COIN);
    }

    function test_withdrawAfterUnlockReturnsPrincipal() public {
        uint256 id = _stake(ALICE, 100 * COIN);

        vm.prank(ALICE);
        staking.requestUnstake(id);

        vm.warp(block.timestamp + 7 days);
        vm.prank(ALICE);
        (uint256 amount,) = staking.withdraw(id);

        assertEq(amount, 100 * COIN);
        assertEq(token.balanceOf(ALICE), 1_000 * COIN);
        assertEq(staking.totalPrincipal(), 0);
        assertEq(staking.totalStaked(), 0);
        assertTrue(staking.position(id).closed);
    }

    function test_outsiderCannotWithdraw() public {
        uint256 id = _stake(ALICE, 100 * COIN);
        vm.prank(ALICE);
        staking.requestUnstake(id);
        vm.warp(block.timestamp + 7 days);

        vm.prank(STRANGER);
        vm.expectRevert(JAILStaking.NotOwner.selector);
        staking.withdraw(id);

        assertEq(token.balanceOf(ALICE), 900 * COIN);
    }

    function test_ownerCannotRequestTwice() public {
        uint256 id = _stake(ALICE, 100 * COIN);
        vm.prank(ALICE);
        staking.requestUnstake(id);
        vm.prank(ALICE);
        vm.expectRevert(JAILStaking.AlreadyRequested.selector);
        staking.requestUnstake(id);
    }

    // --- rewards -------------------------------------------------------------

    function test_rewardComesFromTheFundedPool() public {
        _stake(ALICE, 100 * COIN);

        // 1 coin per second, and 10 coins in the pool. Bob funds it, so Alice's balance is
        // only the stake and the reward.
        _fund(BOB, 10 * COIN);
        staking.setRewardRate(COIN);

        vm.warp(block.timestamp + 10 seconds);

        assertEq(staking.availableRewards(), 10 * COIN);
        assertEq(staking.earned(1), 10 * COIN);

        vm.prank(ALICE);
        staking.requestUnstake(1);
        vm.warp(block.timestamp + 7 days);

        vm.prank(ALICE);
        (, uint256 reward) = staking.withdraw(1);

        assertEq(reward, 10 * COIN);
        assertEq(token.balanceOf(ALICE), 1_010 * COIN);
        assertEq(token.balanceOf(address(staking)), 0);
    }

    function test_rewardNeverExceedsTheFundedPool() public {
        _stake(ALICE, 100 * COIN);

        _fund(BOB, 5 * COIN);
        staking.setRewardRate(COIN);

        vm.warp(block.timestamp + 10 seconds); // owed 10, funded 5

        vm.prank(ALICE);
        staking.requestUnstake(1);
        vm.warp(block.timestamp + 7 days);

        vm.prank(ALICE);
        (uint256 amount, uint256 reward) = staking.withdraw(1);

        assertEq(amount, 100 * COIN);
        assertEq(reward, 5 * COIN);
        assertEq(token.balanceOf(ALICE), 1_005 * COIN);
    }

    function test_rewardNeverTouchesAnotherStakersPrincipal() public {
        _stake(ALICE, 100 * COIN);
        _stake(BOB, 100 * COIN);

        _mint(STRANGER, 5 * COIN);
        vm.prank(STRANGER);
        token.approve(address(staking), type(uint256).max);
        _fund(STRANGER, 5 * COIN);
        staking.setRewardRate(10 * COIN); // far more than the pool

        vm.warp(block.timestamp + 10 seconds);

        vm.prank(ALICE);
        staking.requestUnstake(1);
        vm.warp(block.timestamp + 7 days);

        vm.prank(ALICE);
        (, uint256 reward) = staking.withdraw(1);
        assertEq(reward, 5 * COIN);

        // Bob's 100 coins are still there, to the coin.
        assertEq(token.balanceOf(address(staking)), 100 * COIN);
        assertEq(staking.availableRewards(), 0);
    }

    function test_fundRewardsPullsTokens() public {
        uint256 before = token.balanceOf(address(staking));
        _fund(ALICE, 50 * COIN);
        assertEq(token.balanceOf(address(staking)), before + 50 * COIN);
        assertEq(staking.availableRewards(), 50 * COIN);
    }

    function _fund(address who, uint256 amount) private {
        vm.prank(who);
        staking.fundRewards(amount);
    }

    // --- admin and pause -----------------------------------------------------

    function test_setRewardRateIsAdminOnly() public {
        vm.prank(ALICE);
        vm.expectRevert();
        staking.setRewardRate(COIN);

        staking.setRewardRate(COIN);
        assertEq(staking.rewardRate(), COIN);
    }

    function test_pauseBlocksStakeAndWithdraw() public {
        uint256 id = _stake(ALICE, 100 * COIN);
        vm.prank(ALICE);
        staking.requestUnstake(id);
        vm.warp(block.timestamp + 7 days);

        staking.pause();

        vm.prank(ALICE);
        vm.expectRevert();
        staking.stake(1 * COIN);

        vm.prank(ALICE);
        vm.expectRevert();
        staking.withdraw(id);

        staking.unpause();
        vm.prank(ALICE);
        staking.withdraw(id);

        assertEq(staking.totalStaked(), 0);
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
