# GH-546. A real sshd in a throwaway Debian container (support/ssh-host.ts, needs docker, ssh, ssh-keygen, ssh-keyscan, network for apt) and a
# run-local ssh config (AGENT_DECK_SSH_CONFIG=<run>/ssh/config): the owner's ~/.ssh is never read or written. Settings › Sides › Add Side is the
# only entry to handshake / check / install / start a Side (ADR-0048); Open project follows the Side selected in the sidebar. The container has a small CLI
# stub (side.check --version + a TUI lifecycle marker/echo), not a real Claude login. Skips itself on Windows.
Feature: Open a project on an SSH host

  Scenario: Settings › Sides adds the SSH host and shows it running
    Given a throwaway SSH host
    When I add the SSH Side "e2e-ok" in Settings
    Then the Settings row of the SSH host "e2e-ok" says "Running"
    And I capture "ssh-added"

  Scenario: A project on the SSH host has its file tree, git changes, Terminal with the login profile PATH and cwd routing
    Given a throwaway SSH host
    When I add the SSH Side "e2e-ok" in Settings
    And I open the SSH Side project folder
    Then the sidebar shows the project under the side "SSH: e2e-ok"
    And the Files pane lists "hello.txt"
    And the Changes pane lists "hello.txt"
    When I toggle the terminal from the side panel
    And I type "echo GH546-$((6*7))" in the terminal
    Then the terminal shows "GH546-42"
    And I capture "ssh-project"
    When I type "command -v gh592-tool" in the terminal
    Then the terminal shows "/opt/gh592/bin/gh592-tool"
    And I capture "ssh-login-path"
