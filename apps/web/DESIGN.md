# Afterframe interface system

Afterframe is an editorial dark interface for discovering, organizing, watching,
and reading media. Preserve the warm cream type, charcoal surfaces, rust actions,
and peach selection treatment. The reader and video stage are immersive variants
of this system.

## Source of truth

`packages/shared/src/theme.css` owns colors, spacing, typography, radii, control
dimensions, icon presets, motion timing, and application overlay layers. Component
styles consume these tokens; new palette literals belong in the theme.

Use Inter for controls and body copy, Instrument Sans for headings, and `--af-mono`
for code, time values, and keyboard shortcuts. Section headings use
`--af-type-subheading`, `--af-leading-subheading`, weight 700, and -.02em tracking.
Captions and operational metadata are at least `--af-type-caption` (12px).

Spacing follows 4, 8, 12, 16, 24, 32, and 48px. Regular media rails use 12px gaps;
landscape rails use 16px. Column calculations must use the same gap token.
Radii use named tokens; sheets use `--af-radius-sheet`, pills
`--af-radius-pill`, and keycaps `--af-radius-sm`.

## Controls and states

- Buttons use `af-button` with `af-primary` or `af-secondary`. Native buttons are
  the shared CSS primitive. Use `af-control-compact` explicitly for compact utility
  actions; do not override the primitive through a page ancestor.
- Controls are 44px by default and 38px in the compact variant. Compact actions
  return to 44px below 45rem. Inputs use `af-input`, never `af-select`.
- Text inputs use 16px text on mobile. `aria-invalid=true` and `:user-invalid`
  receive the shared danger treatment. `FieldError` lives within the active form,
  beside the invalid fields, with a matching `aria-describedby`.
- Use `AfSelect` for selections, including audio and library status. Decorated
  options support status dots without replacing selection or keyboard behavior.
- Immediate boolean preferences use `SwitchField`. Checkboxes remain appropriate
  for membership, import selection, and consent-like choices.
- `IconFrame` supplies the shared 24-unit grid, 1.8 stroke, and 14/16/20/24px size
  presets. The player's 2.6-unit pause bars are an intentional optical adjustment.
- Disabled actions retain their resting appearance and do not adopt hover or
  pressed affordances. Keyboard focus uses the shared peach outline.

Status colors are semantic: watching/info, completed/success, hold/gold,
dropped/danger, planned/secondary ink. Completed badges use the same success
foreground and shared tinted fill as the rest of the library.

## Layout and responsive behavior

Standard content, notices, and navigation align to `af-wrap` and the shared fluid
gutter/page-width calculation. Theatre mode is full width, with constrained inner
text and controls. Reader imagery and mobile video may be full bleed.

Root typography scales fluidly above 1440px so rem-based controls, spacing, and
content widths grow with the viewport. Wide screens without hover or a mouse get
larger type and controls automatically. Header navigation collapses according to
its available container width at the rendered type size. Directional navigation
works without a mode switch; TV & Remote contains pairing and screensaver tools.

Browse filtering changes at `COMPACT_BROWSE_QUERY` (45rem), across Movies, TV,
Anime, Manga, and schedules. Mobile filters live in a sheet; desktop advanced
filters live in a popover. Keep validation and focus inside the active surface.

Structured dialogs own their header/content padding and use `af-modal-structured`.
Generic modal sizing must not add a second content inset.

## Overlays and feedback

Global layers ascend through header, bottom navigation, scrim/modal, popover,
sheet scrim/sheet, select, and toast. Local player/reader layers are scoped to
their stage. Use named tokens for application-wide overlay ordering.

Every modal includes `ModalToastHost`. Toasts and their live announcements move
into the active dialog, so feedback and Undo stay in its focus/accessibility
context. Closing it restores feedback to the previous host or document body.
Select popups inside dialogs or fullscreen use `ModalPortalContext`.

Use `Loading` with a layout-appropriate shape, `EmptyState` for initial emptiness,
and its compact variant for filtered results. Filtered states include a reset
action. `CatalogProblem` handles catalog errors; `InlineMessage`/`FieldError`
handle local errors, progress, and success.

## Immersive variants and motion

Reader canvas, glass, scrim, shadows, OLED mode, and browser chrome resolve shared
reader tokens. Floating reader capsules may use compact dimensions to preserve
the page canvas; settings use the same switches, text roles, and keycaps as the
application. Video captions scale with the stage and the user's caption settings.

OS reduced motion and the application's reduced-motion preference use static
alternatives. Seek/action acknowledgements remain opaque until their normal
React dismissal. Remove spatial movement and persistent loops while retaining
useful color, focus, selection, and status feedback. Never collapse animations
to .01ms.

## Verification

Run typecheck, lint, API/frontend tests, and the production build. For changes to
these contracts, check 360, 640, 720, 960, 1440, and ultrawide layouts; keyboard
selection; validation; modal feedback; disabled states; reduced motion; and
player fullscreen. Preserve dynamic inline measurements for progress and reader
geometry rather than replacing them with static CSS values.
