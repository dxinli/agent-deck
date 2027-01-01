# GH-549, ADR 0023. An SSH Side after a Hub restart: reattach to the same Hub of the host. Same throwaway sshd and run-local ssh config as
# ssh-side-survive.feature (AGENT_DECK_SSH_CONFIG under the run folder: the owner's ~/.ssh is never read or written); the Side is added through
# Settings › Sides. Skips itself on Windows.
Feature: An SSH Side after a Hub restart

  Scenario: A Hub restart reattaches to the same Hub of the host
    Given a throwaway SSH host
    When I add the SSH Side "e2e-ok" in Settings
    And I open the SSH Side project folder
    And I open the app and Settings › Sides
    Then the Settings row of the SSH host "e2e-ok" says "Running"
    When I remember the Hub of the SSH host
    And I reload the app and the daemon restarts and I open Settings › Sides
    Then the Settings row of the SSH host "e2e-ok" says "Running"
    And the Hub of the SSH host is the remembered one
    And I capture "reattached-same-hub"
