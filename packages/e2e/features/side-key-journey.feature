# ADR-0046 Side key journey. Reuses the throwaway sshd fixture (support/ssh-host.ts, needs docker, ssh, ssh-keygen, ssh-keyscan, network for apt) and
# the run-local ssh config (AGENT_DECK_SSH_CONFIG=<run>/ssh/config): the owner's ~/.ssh is never read or written. Settings › Sides is the only entry:
# e2e-ok (root) has tmux + a tiny CLI stub (no real Claude login: a TUI session marker/echo); e2e-blocked is the same machine through user `plain`
# with no supported CLI (blocked); e2e-auth / e2e-hostkey / e2e-down fail the handshake and stay hidden. Side sessions run on the Side; the sidebar
# lists only the selected node and a Hub-local session keeps working beside the Side. Skips itself on Windows.
Feature: Side setup, session lifecycle and per-Side isolation

  Scenario: Settings › Sides discovers handshaken candidates, rejects a Side missing a supported CLI and adds the working machine
    Given a throwaway SSH host
    When I open the app and Settings › Sides
    And I open Add Side
    Then the Add Side panel offers "e2e-ok" and "e2e-blocked" and hides "e2e-auth", "e2e-down" and "e2e-hostkey"
    When I choose the Add Side alias "e2e-blocked" and add it
    Then the Add Side panel shows the blocked reason for "e2e-blocked"
    When I choose the Add Side alias "e2e-ok" and add it
    Then the Settings row of the SSH host "e2e-ok" says "Running"
    And I capture "side-added"

  Scenario: A Side session runs on the Side, the sidebar is isolated per Side and a Hub-local session still works
    Given a throwaway SSH host
    And the SSH Side "e2e-ok" is added and running
    Then the sidebar Side selector offers "This machine (Hub)" and "SSH: e2e-ok"
    When I open the remote project folder
    Then the sidebar Side selector is set to "SSH: e2e-ok"
    And the sidebar shows the SSH project "/root/e2e-proj"
    When I start a new TUI session in the remote project
    Then the terminal shows "agent-deck-e2e-side-cli ready"
    When I type "ping" in the terminal
    Then the terminal shows "agent-deck-e2e-side-cli: ping"
    And the sidebar lists a session under "/root/e2e-proj"
    And I capture "side-session"
    When I switch the sidebar Side selector to "This machine (Hub)"
    Then the sidebar does not show the SSH project "/root/e2e-proj"
    When I open the scratch project on this machine
    And I start a new TUI session on this machine
    Then the TUI terminal is shown
    And the sidebar shows the scratch project
    And the sidebar does not show the SSH project "/root/e2e-proj"
    And I capture "hub-local-session"
    When I switch the sidebar Side selector to "SSH: e2e-ok"
    Then the sidebar shows the SSH project "/root/e2e-proj"
    And the sidebar lists a session under "/root/e2e-proj"
    And the sidebar does not show the scratch project
    When I open the Side session from the sidebar
    Then the terminal shows "agent-deck-e2e-side-cli ready"
    And I capture "side-reopened"
