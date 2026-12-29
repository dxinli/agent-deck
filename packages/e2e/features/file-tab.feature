Feature: Session files open and edit in the Files pane (GH-399)

  Background:
    Given the scratch project has the file "src/a.ts" with the text "export const a = 1;"
    And the scratch project has the file "notes.md" with the text "# Notes"

  Scenario: A Session file opens from the tree and Quick Open in the Files pane, never twice, and closes
    Given the viewport is 1440x900
    And a TUI session
    When I open the Files tab of the side panel
    And I expand the tree folder "src"
    And I open the tree file "src/a.ts"
    Then the Files editor shows the file "src/a.ts" with the text "export const a = 1;"
    And there is one Files editor tab "a.ts"
    And there is no top-level file tab
    And I capture "files-pane-from-tree"
    When I Quick open "src/a.ts"
    Then the Files editor shows the file "src/a.ts" with the text "export const a = 1;"
    And there is one Files editor tab "a.ts"
    And there is no top-level file tab
    And I capture "files-pane-quick-open"
    When I type "// edit " at the start of the Files editor "a.ts"
    Then the Files editor tab "a.ts" is dirty
    When I close the Files editor tab "a.ts" and accept the question
    Then there are no Files editor tabs
    And I capture "files-pane-closed"

  Scenario: A file in no project opens in the Filesystem Tool view and stays after a reload
    Given the viewport is 1440x900
    And the run has the file "projects/loose/a.ts" with the text "export const loose = 1;"
    And the app is open
    When I open the file by path "projects/loose/a.ts"
    Then the Filesystem Tool view shows the file "a.ts" with the text "export const loose = 1;"
    And there is one Filesystem editor tab "a.ts"
    And there is no top-level file tab
    And I capture "filesystem-tool-file"
    When I reload the page
    Then the Filesystem Tool view shows the file "a.ts" with the text "export const loose = 1;"
    And there is no top-level file tab
    And I capture "filesystem-tool-file-reload"
    Given the viewport is 390x844
    Then the page is exactly 390px wide
