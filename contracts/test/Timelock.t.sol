// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

interface Vm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert() external;
}

/// @dev A stand-in for a parameter the timelock may change.
contract Target {
    uint256 public value;

    function set(uint256 v) external {
        value = v;
    }
}

/// @dev The timelock is OpenZeppelin's TimelockController used directly. A wrapper would add
///      nothing, so there is no JAILTimelock.sol. Design document §8.1.
contract TimelockTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant MIN_DELAY = 1 days;
    bytes32 private constant SALT = keccak256("jailcoin-timelock-test");

    TimelockController private timelock;
    Target private target;
    bytes private data;

    address private constant STRANGER = address(0xBAD);

    function setUp() public {
        address[] memory proposers = new address[](1);
        proposers[0] = address(this);
        address[] memory executors = new address[](1);
        executors[0] = address(this);

        timelock = new TimelockController(MIN_DELAY, proposers, executors, address(0));
        target = new Target();
        data = abi.encodeWithSignature("set(uint256)", 42);
    }

    function test_cannotExecuteBeforeTheDelay() public {
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, MIN_DELAY);

        vm.warp(block.timestamp + MIN_DELAY - 1);
        vm.expectRevert();
        timelock.execute(address(target), 0, data, bytes32(0), SALT);

        assertEq(target.value(), 0);
    }

    function test_executeAfterTheDelay() public {
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, MIN_DELAY);

        vm.warp(block.timestamp + MIN_DELAY);
        timelock.execute(address(target), 0, data, bytes32(0), SALT);

        assertEq(target.value(), 42);
    }

    function test_scheduleBelowTheMinimumDelayReverts() public {
        vm.expectRevert();
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, 1 hours);
    }

    function test_strangerCannotSchedule() public {
        vm.prank(STRANGER);
        vm.expectRevert();
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, MIN_DELAY);
    }

    function test_cannotExecuteAnOperationThatWasNeverScheduled() public {
        vm.warp(block.timestamp + MIN_DELAY);
        vm.expectRevert();
        timelock.execute(address(target), 0, data, bytes32(0), SALT);
    }

    function test_theSameScheduleCannotBeUsedTwice() public {
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, MIN_DELAY);
        vm.expectRevert();
        timelock.schedule(address(target), 0, data, bytes32(0), SALT, MIN_DELAY);
    }

    // --- helpers -------------------------------------------------------------

    function assertEq(uint256 a, uint256 b) internal pure {
        require(a == b, "values are not equal");
    }
}
