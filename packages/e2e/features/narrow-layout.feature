Feature: Narrow layout

  Scenario Outline: The session stays in the main area and the Pane sheet opens at <width>x<height>
    Given the viewport is <width>x<height>
    And a TUI session
    Then the tab switcher is inside the titlebar and above the session
    And the page has no horizontal scroll
    And I capture "titlebar"
    When I open the Pane sheet from the session header
    Then the Pane sheet shows the fixed pane tabs
    And the page has no horizontal scroll
    And I capture "pane-sheet"
    When I open the "files" pane in the Pane sheet
    Then the Files pane shows inside the Pane sheet
    And the page has no horizontal scroll
    And I capture "pane-sheet-files"
    When I close the Pane sheet with its Back button
    Then the session is shown and the Pane sheet is closed
    And the page has no horizontal scroll
    When I open the Pane sheet from the session header
    And I close the Pane sheet with Escape
    Then the session is shown and the Pane sheet is closed

    Examples:
      | width | height |
      | 390   | 844    |
      | 360   | 780    |
