Feature: Reconnect after the page was offline

  Scenario Outline: A TUI session comes back after the page was offline
    Given the viewport is <size>
    And the page's connection to the daemon can be cut
    And the app is open
    And I open the scratch project
    And I start a new TUI session
    When the connection to the daemon is cut
    And I wait 5 seconds
    And the connection to the daemon is back
    Then the app is connected
    And the TUI terminal is shown
    And the session shows no syncing indicator
    And the page has no horizontal scroll
    And I capture "<name>"

    Examples:
      | size     | name                  |
      | 1440x900 | reconnect-reply-wide  |
      | 390x844  | reconnect-reply-phone |
