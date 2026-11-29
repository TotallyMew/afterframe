# UI consistency remediation

This change addresses every finding from the frontend consistency audit. The
maintained baseline is in `apps/web/DESIGN.md`; tokens live in
`packages/shared/src/theme.css`.

| Finding | Resolution |
| --- | --- |
| H1 Mobile validation outside its sheet | Year and episode range errors now render inside the active filter form, with invalid fields described by the local error and focus returned to the first invalid field. |
| H2 Sheets cover feedback | Modal toast hosts keep notifications, announcements, dismissal, and Undo inside the active dialog. Global overlay ordering uses shared tokens. |
| M1 Conflicting completed colors | Charts, dots, and History badges use shared semantic status colors and a success-tinted completed fill. |
| M2 Independent reader palette | Reader canvas, glass, OLED, scrim, shadows, and browser theme color resolve shared tokens. |
| M3 Control size and hover drift | Compact buttons/selects are explicit variants; page descendant overrides were removed, and disabled actions exclude hover/press feedback. |
| M4 Mobile input typography | Inputs no longer borrow select classes. The shared input role uses 16px mobile text. |
| M5 Double account padding | Structured modals own their padding and are excluded from generic mobile padding. |
| M6 Theatre layout | The theatre shell explicitly spans the viewport; inner content uses the shared constrained gutter calculation. |
| M7 Notice alignment | Global notices use the same width and maximum-width calculation as page content. |
| M8 Filter adaptation | Movies, TV, Anime, Manga, and schedules share the 45rem compact-browse query and mobile sheet pattern. |
| M9 Heading typography | Settings and account section headings use shared font, size, weight, tracking, and leading roles. |
| M10 Small metadata | Schedule metadata, subtitle badges, and other small interface labels use the caption token. |
| M11 Parallel controls | Reader preferences use shared switches; native audio and poster status selections use the shared decorated select and portal behavior. |
| M12 Empty/loading drift | Library loading uses the row skeleton. Browse, library, history, ratings, notifications, recommendations, and chapter filtering use shared empty-state variants with reset actions where applicable. |
| M13 Error treatment | Shared inline/field errors and invalid-input styles use danger tokens, distinct from progress/success feedback. |
| M14 Reduced-motion feedback | Explicit static alternatives preserve action and seek acknowledgements for their normal lifetime; the .01ms blanket override was removed. |
| L1 Spacing literals | Section rhythm, heading spacing, notices, and rail gaps use spacing tokens; rail column arithmetic uses the same gap variables. |
| L2 Sheet radius | Mobile sheets and Settings use the named sheet radius. Pill radii use the shared pill token. |
| L3 Icon renderer drift | App, player, select, filter, reader, and settings glyphs share IconFrame sizing and stroke presets. The pause-bar optical exception is documented. |
| L4 Reader keycaps | Reader shortcuts reuse the shared monospace keycap treatment. |

## Validation

- TypeScript checks for web and API, ESLint, and the production build.
- API and frontend regression suites, including invalid mobile filter submission
  and toast/Undo placement while opening and closing a modal.
- An isolated Chromium browser pass using deterministic catalog/guest fixtures:
  16 directory/detail routes at 320, 360, 640, 720, 960, 1440, and 1920px (112
  combinations), with no page-level horizontal overflow or runtime errors.
- Browser interaction checks: year/episode range validation, mobile input size,
  first-error focus, account padding, modal toast hit testing, theatre width,
  player fullscreen, reader switches/keycaps, and reduced-motion acknowledgement.
- Visual inspection of desktop/mobile browse, library, title details, validation,
  modal feedback, and reader settings screenshots.

Browser fixture checks validate application layout and behavior; external media
providers and physical-device rendering are outside this deterministic pass.
