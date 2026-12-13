// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {JailCoin} from "../JailCoin.sol";
import {JAILGovernance} from "../JAILGovernance.sol";

interface Vm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function roll(uint256 blockNumber) external;
    function expectRevert() external;
    function expectRevert(bytes calldata data) external;
    function expectRevert(bytes4 selector) external;
}

/// @dev A stand-in for a configurable parameter the governor may change.
contract Box {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }
}

contract GovernanceTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant COIN = 1e18;
    uint256 private constant VOTING_BLOCKS = 10;
    uint256 private constant DELAY = 1 days;
    uint256 private constant THRESHOLD = 100 * COIN;
    uint256 private constant QUORUM_BPS = 400; // 4 %

    JailCoin private token;
    JAILGovernance private gov;
    Box private box;

    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant STRANGER = address(0xBAD);

    function setUp() public {
        token = new JailCoin("JailCoin", "JAIL", 10 ** 30, address(this));
        token.grantRole(token.MINTER_ROLE(), address(this));
        gov = new JAILGovernance(address(token), VOTING_BLOCKS, DELAY, THRESHOLD, QUORUM_BPS);
        box = new Box();

        _mint(ALICE, 1_000 * COIN);
        _mint(BOB, 300 * COIN);
    }

    function _mint(address to, uint256 amount) private {
        token.mintAndAnchor(to, amount, bytes32(0), bytes32(0), bytes32(0), 1);
    }

    function _propose(address who) private returns (uint256 id) {
        vm.prank(who);
        id = gov.propose(keccak256("raise the award cap"), address(box), 0, abi.encodeWithSignature("set(uint256)", 42));
    }

    // --- proposing -----------------------------------------------------------

    function test_proposeBelowThresholdReverts() public {
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(JAILGovernance.BelowThreshold.selector, 0, THRESHOLD));
        gov.propose(keccak256("nothing"), address(box), 0, "");
    }

    function test_proposeRecordsSnapshotAndEnd() public {
        uint256 id = _propose(ALICE);
        (
            address proposer,
            bytes32 descriptionHash,
            address target,
            ,
            uint256 snapshot,
            uint256 endBlock,
            ,
            ,
            ,
            bool executed
        ) = gov.proposal(id);

        assertEq(proposer, ALICE);
        assertEq(descriptionHash, keccak256("raise the award cap"));
        assertEq(target, address(box));
        assertEq(snapshot, block.number);
        assertEq(endBlock, block.number + VOTING_BLOCKS);
        assertFalse(executed);
    }

    // --- voting --------------------------------------------------------------

    function test_voteCountsWeight() public {
        uint256 id = _propose(ALICE);

        vm.prank(ALICE);
        gov.vote(id, true);

        (, , , , , , uint256 forVotes, uint256 againstVotes, , ) = gov.proposal(id);
        assertEq(forVotes, 1_000 * COIN);
        assertEq(againstVotes, 0);
        assertTrue(gov.hasVoted(id, ALICE));
    }

    function test_cannotVoteTwice() public {
        uint256 id = _propose(ALICE);

        vm.prank(ALICE);
        gov.vote(id, true);

        vm.prank(ALICE);
        vm.expectRevert(JAILGovernance.AlreadyVoted.selector);
        gov.vote(id, true);
    }

    function test_voteAfterEndReverts() public {
        uint256 id = _propose(ALICE);

        vm.roll(block.number + VOTING_BLOCKS + 1);

        vm.prank(ALICE);
        vm.expectRevert(JAILGovernance.VotingClosed.selector);
        gov.vote(id, true);
    }

    function test_walletWithNoCoinsCannotVote() public {
        uint256 id = _propose(ALICE);

        vm.prank(STRANGER);
        vm.expectRevert(JAILGovernance.NoVotingPower.selector);
        gov.vote(id, true);
    }

    // --- quorum --------------------------------------------------------------

    function test_belowQuorumIsDefeated() public {
        // Supply grows, so 4 % is now above what ALICE alone holds.
        _mint(BOB, 100_000 * COIN);

        uint256 id = _propose(ALICE);
        vm.prank(ALICE);
        gov.vote(id, true);

        vm.roll(block.number + VOTING_BLOCKS + 1);

        assertEq(uint256(gov.state(id)), uint256(JAILGovernance.State.Defeated));
        assertEq(gov.quorum(id), (101_300 * COIN * QUORUM_BPS) / 10_000);
    }

    // --- execution -----------------------------------------------------------

    function _passProposal() private returns (uint256 id) {
        id = _propose(ALICE);
        vm.prank(ALICE);
        gov.vote(id, true);
        vm.roll(block.number + VOTING_BLOCKS + 1);
    }

    function test_succeededProposalIsNotQueuedYet() public {
        uint256 id = _passProposal();
        assertEq(uint256(gov.state(id)), uint256(JAILGovernance.State.Succeeded));

        vm.expectRevert(JAILGovernance.NotQueued.selector);
        gov.execute(id);
    }

    function test_executeRunsCallAfterTheDelay() public {
        uint256 id = _passProposal();

        gov.queue(id);
        assertEq(uint256(gov.state(id)), uint256(JAILGovernance.State.Queued));

        vm.warp(block.timestamp + DELAY);
        gov.execute(id);

        assertEq(box.value(), 42);
        assertEq(uint256(gov.state(id)), uint256(JAILGovernance.State.Executed));

        vm.expectRevert(JAILGovernance.AlreadyExecuted.selector);
        gov.execute(id);
    }

    function test_executeBeforeTheDelayReverts() public {
        uint256 id = _passProposal();
        gov.queue(id);

        vm.warp(block.timestamp + DELAY - 1);
        vm.expectRevert();
        gov.execute(id);

        assertEq(box.value(), 0);
    }

    function test_queueBeforeTheVoteEndsReverts() public {
        uint256 id = _propose(ALICE);

        vm.expectRevert(JAILGovernance.VotingStillOpen.selector);
        gov.queue(id);
    }

    // --- helpers -------------------------------------------------------------

    function assertEq(uint256 a, uint256 b) internal pure {
        require(a == b, "values are not equal");
    }

    function assertEq(address a, address b) internal pure {
        require(a == b, "addresses are not equal");
    }

    function assertEq(bytes32 a, bytes32 b) internal pure {
        require(a == b, "hashes are not equal");
    }

    function assertTrue(bool v) internal pure {
        require(v, "value is not true");
    }

    function assertFalse(bool v) internal pure {
        require(!v, "value is not false");
    }
}
