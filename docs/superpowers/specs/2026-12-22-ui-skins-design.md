# UI skins: keep Crew as it is and add VS Code

Status: approved in chat on 2026-12-22 (appearance only, in its own pull request).

## Why

People keep the dashboard open next to their editor all day. They should be able to give it the editor's look without losing the current one.

## Goals

- Two skins: **Crew** (`crew`, the default) and **VS Code** (`vscode`, dark).
- An "Apariencia" selector. The change is immediate and never touches a draft, focus, selection, scroll or open panel.
- The choice is remembered per browser. It affects nobody else.
- A third skin is one more block of token values and one more option.

## Non-goals

- VS Code's structure: activity bar, tabs, status bar. Places, buttons and texts stay the same.
- Following the system theme, a light VS Code skin, a server-side preference, custom colors.
- VS Code's logo, icons or bundled fonts.

## Anti-goals

- Any visible change in Crew.
- A list of per-selector overrides for the new skin. A skin sets tokens only.

## Approaches

1. **Token blocks on `<html data-skin>` (chosen).** Nearly every color is already a token; about 35 literals move into tokens first. One set of rules to maintain.
2. A second stylesheet per skin. Freer, but every later change needs two edits and two reviews.
3. Copying the structure of VS Code as well. Closest look, but two interfaces to maintain. Rejected by the user.

## Design

**Tokens.** On a dark background one accent cannot serve both as text and as a fill under white text, so fills get their own tokens: `--fy-accent-fill`, `--fy-accent-fill-hover`, `--fy-on-accent`, `--fy-down-fill`. New tokens also cover hover and press tints, neutral pills, the neutral and warning dots, queued stripes, the backdrop, the menu shadow and the control heights. In Crew each one has exactly the value used today.

**VS Code values.**

| Token | Value | Token | Value |
|---|---|---|---|
| bg | `#181818` | accent (text, lines) | `#4daafc` |
| surface | `#1f1f1f` | accent-hover | `#7cc4ff` |
| track | `#2b2b2b` | accent-fill | `#0078d4` |
| text | `#e6e6e6` | accent-fill-hover | `#026ec1` |
| body | `#cccccc` | on-accent | `#ffffff` |
| mute | `#9d9d9d` | accent-soft | `#04395e` |
| line | `#2b2b2b` | accent-tint | `#1b2b3a` |
| line-2 | `#454545` | ok / ok-bg | `#89d185` / `#1c2f1f` |
| down / down-bg | `#f88070` / `#3a1d1d` | warn / warn-bg | `#e2c08d` / `#352a14` |

Corners 2, 3 and 4 px; pills 3 px. Controls 28 px and compact controls 24 px. Font: the system interface font, with Menlo or Consolas for code and tool activity. Menus keep a shadow; other surfaces are separated by lines. If a value misses the contrast rule below, adjust the value, not the rule.

**Selector.** "Apariencia" with "Crew" and "VS Code" sits in the top bar and moves into the sidebar drawer with the other view controls on small screens. It is a native labelled `<select>`.

**Storage.** `localStorage['crew-skin']`. A script in `<head>`, before the styles, sets `data-skin`, so the page never flashes the other skin. An unknown value, or storage that throws, means `crew`. A change in one tab reaches the others through the `storage` event.

## Constraints

- Text and status pairs reach 4.5:1 in every skin; focus rings reach 3:1. Control borders stand out at least as much as in Crew (about 1.6:1; VS Code's `line-2` gives 1.7:1). Status is never color alone.
- Touch controls stay 44 px in every skin. Text stays at 12 px or more.
- UI text in neutral Spanish, without voseo. No new dependency, no `!important`, no network request.

## Left to the builder

Exact token names beyond those above, and where the selector sits among the top bar controls.
