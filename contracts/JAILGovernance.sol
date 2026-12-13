// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title JAILGovernance
/// @notice A minimal proposal and vote contract. Design document §10.5.
/// @dev Governance can change configurable parameters of the system. It can never change the
///      issuance formula, the canonical supply accounting, the past issuance records, or the
///      cross-chain backing rules. Those are constants in the code, not settings.
///
///      Vote weight is the voter's token balance. When the token supports ERC-20 Votes
///      (`getPastVotes` / `getPastTotalSupply`, as OpenZeppelin's ERC20Votes does), the weight is
///      read at the proposal's snapshot block, so moving coins after the proposal cannot move
///      votes. With a plain ERC-20 the snapshot functions do not exist, so the weight is the
///      balance when the vote is cast. The two reads use a low-level staticcall, so this contract
///      works with either token. The fallback is weaker; move the token to ERC20Votes before
///      governance holds anything of value.
contract JAILGovernance {
    enum State {
        Active,
        Defeated,
        Succeeded,
        Queued,
        Executed
    }

    struct Proposal {
        address proposer;
        bytes32 descriptionHash;
        address target;
        uint256 value;
        bytes data;
        uint256 snapshot;
        uint256 endBlock;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 eta;
        bool executed;
    }

    IERC20 public immutable token;

    /// @notice Blocks a vote stays open.
    uint256 public immutable votingPeriod;
    /// @notice Seconds between a successful vote and execution.
    uint256 public immutable executionDelay;
    /// @notice Tokens a proposer must hold.
    uint256 public immutable proposalThreshold;
    /// @notice Quorum as a share of supply, in basis points (400 = 4 %).
    uint256 public immutable quorumBps;

    uint256 public proposalCount;

    mapping(uint256 => Proposal) private proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => mapping(address => uint256)) public votesOf;

    event Proposed(uint256 indexed id, address indexed proposer, address target, uint256 snapshot, uint256 endBlock);
    event Voted(uint256 indexed id, address indexed voter, bool support, uint256 weight);
    event Queued(uint256 indexed id, uint256 eta);
    event Executed(uint256 indexed id, address indexed target);

    error BelowThreshold(uint256 have, uint256 need);
    error UnknownProposal();
    error VotingClosed();
    error VotingStillOpen();
    error AlreadyVoted();
    error NoVotingPower();
    error NotSucceeded();
    error NotQueued();
    error TooEarly(uint256 eta);
    error AlreadyExecuted();
    error CallFailed();
    error BadParams();

    constructor(
        address token_,
        uint256 votingPeriod_,
        uint256 executionDelay_,
        uint256 proposalThreshold_,
        uint256 quorumBps_
    ) {
        if (token_ == address(0)) revert BadParams();
        if (votingPeriod_ == 0) revert BadParams();
        if (quorumBps_ > 10_000) revert BadParams();
        token = IERC20(token_);
        votingPeriod = votingPeriod_;
        executionDelay = executionDelay_;
        proposalThreshold = proposalThreshold_;
        quorumBps = quorumBps_;
    }

    // --- write ---------------------------------------------------------------

    /// @notice Make a proposal. The caller must hold proposalThreshold tokens.
    function propose(bytes32 descriptionHash, address target, uint256 value, bytes calldata data)
        external
        returns (uint256 id)
    {
        uint256 balance = token.balanceOf(msg.sender);
        if (balance < proposalThreshold) revert BelowThreshold(balance, proposalThreshold);
        if (target == address(0)) revert BadParams();

        id = ++proposalCount;
        Proposal storage p = proposals[id];
        p.proposer = msg.sender;
        p.descriptionHash = descriptionHash;
        p.target = target;
        p.value = value;
        p.data = data;
        p.snapshot = block.number;
        p.endBlock = block.number + votingPeriod;

        emit Proposed(id, msg.sender, target, p.snapshot, p.endBlock);
    }

    /// @notice Vote once on one proposal. support = true is a vote for.
    function vote(uint256 id, bool support) external {
        Proposal storage p = proposals[id];
        if (p.proposer == address(0)) revert UnknownProposal();
        if (p.executed) revert AlreadyExecuted();
        if (block.number > p.endBlock) revert VotingClosed();
        if (hasVoted[id][msg.sender]) revert AlreadyVoted();

        uint256 weight = _weight(msg.sender, p.snapshot);
        if (weight == 0) revert NoVotingPower();

        hasVoted[id][msg.sender] = true;
        votesOf[id][msg.sender] = weight;

        if (support) p.forVotes += weight;
        else p.againstVotes += weight;

        emit Voted(id, msg.sender, support, weight);
    }

    /// @notice Start the execution delay after a vote has passed.
    function queue(uint256 id) external {
        Proposal storage p = proposals[id];
        if (p.proposer == address(0)) revert UnknownProposal();
        if (block.number <= p.endBlock) revert VotingStillOpen();
        if (state(id) != State.Succeeded) revert NotSucceeded();
        p.eta = block.timestamp + executionDelay;
        emit Queued(id, p.eta);
    }

    /// @notice Run the proposal after the delay.
    function execute(uint256 id) external {
        Proposal storage p = proposals[id];
        if (p.proposer == address(0)) revert UnknownProposal();
        if (p.executed) revert AlreadyExecuted();
        State s = state(id);
        if (s == State.Succeeded) revert NotQueued();
        if (s != State.Queued) revert NotSucceeded();
        if (block.timestamp < p.eta) revert TooEarly(p.eta);

        p.executed = true;
        (bool ok,) = p.target.call{value: p.value}(p.data);
        if (!ok) revert CallFailed();

        emit Executed(id, p.target);
    }

    // --- views ---------------------------------------------------------------

    /// @notice The phase a proposal is in.
    function state(uint256 id) public view returns (State) {
        Proposal storage p = proposals[id];
        if (p.proposer == address(0)) revert UnknownProposal();
        if (p.executed) return State.Executed;
        if (block.number <= p.endBlock) return State.Active;
        if (p.eta != 0) return State.Queued;
        if (p.forVotes <= p.againstVotes) return State.Defeated;
        if (p.forVotes < _quorum(p.snapshot)) return State.Defeated;
        return State.Succeeded;
    }

    /// @notice One proposal without its calldata.
    function proposal(uint256 id)
        external
        view
        returns (
            address proposer,
            bytes32 descriptionHash,
            address target,
            uint256 value,
            uint256 snapshot,
            uint256 endBlock,
            uint256 forVotes,
            uint256 againstVotes,
            uint256 eta,
            bool executed
        )
    {
        Proposal storage p = proposals[id];
        return (
            p.proposer,
            p.descriptionHash,
            p.target,
            p.value,
            p.snapshot,
            p.endBlock,
            p.forVotes,
            p.againstVotes,
            p.eta,
            p.executed
        );
    }

    /// @notice Votes a proposal needs to pass.
    function quorum(uint256 id) external view returns (uint256) {
        Proposal storage p = proposals[id];
        return _quorum(p.snapshot);
    }

    // --- internals -----------------------------------------------------------

    /// @dev Weight at the snapshot block when the token has checkpoints, else the live balance.
    function _weight(address account, uint256 snapshot) private view returns (uint256) {
        (bool ok, bytes memory ret) =
            address(token).staticcall(abi.encodeWithSignature("getPastVotes(address,uint256)", account, snapshot));
        if (ok && ret.length == 32) return abi.decode(ret, (uint256));
        return token.balanceOf(account);
    }

    function _quorum(uint256 snapshot) private view returns (uint256) {
        uint256 supply;
        (bool ok, bytes memory ret) =
            address(token).staticcall(abi.encodeWithSignature("getPastTotalSupply(uint256)", snapshot));
        if (ok && ret.length == 32) supply = abi.decode(ret, (uint256));
        else supply = token.totalSupply();
        return (supply * quorumBps) / 10_000;
    }
}
