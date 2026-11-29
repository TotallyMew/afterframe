# Mobile usability and accessibility audit

Reviewed 29 November 2026. The player fixes shipped in `9185ff6` (`web-1.0.53`); the follow-up changes cover shared navigation, search, settings, accounts, library, and the manga reader.

## Result

The existing dark interface, typography, semantic controls, focus treatment, and reduced-motion support form a coherent system. The main problems were hidden horizontal navigation, controls sized for a mouse, and overlays that spent too much space on chrome. Those verified issues were corrected while preserving the product's design.

| Dimension | Score | Evidence and limits |
| --- | --- | --- |
| Accessibility | 3/4 | Named controls, visible focus, usable dialogs and improved touch targets. Physical screen-reader testing remains outstanding. |
| Performance | 3/4 | Production build passes; existing main/HLS chunks exceed the Vite 500 kB advisory. No new dependency was added. |
| Theming | 4/4 | Changes use existing design tokens; measured core text and action colors exceed AA text contrast. |
| Responsive behavior | 3/4 | Checked narrow portrait, short viewport, landscape and desktop layouts. Physical iOS/Android gestures remain untested. |
| Implementation integrity | 4/4 | Shared components and existing patterns retained. Source detector found only two font advisories; the project's established Inter/Instrument Sans pairing was intentionally preserved. |
| **Total** | **17/20** | **Good; this is an engineering assessment, not WCAG certification.** |

## Flows inspected

| Step | Flow | Health after changes |
| --- | --- | --- |
| 1 | Home, featured titles, continue watching and reading | Usable; section links now have larger mobile tap areas. |
| 2 | Browse menu, Movies/TV/Anime shared catalog controls | Usable; navigation, labels, filters and close controls checked. |
| 3 | Manga browse and format navigation | All format destinations visible without a hidden horizontal strip. |
| 4 | New & Upcoming, release types and filters | Usable at 320 px; labels remain accessible when select values truncate. |
| 5 | Search, results, keyboard navigation and full-results actions | Input and close control stay fixed while results scroll; compact mobile heading and persistent result actions. |
| 6 | Title details, playback/library actions and credits | No page-width overflow in the checked 320 px movie detail view. |
| 7 | Library/Reading/Ratings/History navigation and empty collections | Sections wrap visibly. Empty saved lists offer discovery instead of a misleading Clear filters action when history exists. |
| 8 | Settings sections, preferences and category changes | All four general categories visible; each selected category has its own correctly sized state. |
| 9 | Sign-in form, labels, password visibility and dialog | Existing autofill/labels retained; larger password toggle and sticky dialog header keep the close action available while scrolling. |
| 10 | Notification popover and signed-out state | Fits the narrow viewport; sign-in and full notifications route available. |
| 11 | Manga reader, chapter/page navigation and reader settings | Chapter arrows, tool dock, settings options and sliders enlarged; controls respect device safe areas. |
| 12 | Player: inline, portrait fullscreen, landscape, subtitles, audio, settings and episodes | Mobile sheets stay in fullscreen; nested subtitle scrolling removed; narrow controls and episode access corrected. |

## Verified findings and fixes

Two major findings (P1) and five minor findings (P2) were grouped by their user impact. All seven groups were addressed.

| Severity | Finding | Correction |
| --- | --- | --- |
| P1 | Fullscreen disabled mobile sheets and constrained subtitle popups by a 16:9 width calculation. | Fullscreen-aware portal shared by subtitles, settings, audio and episodes; viewport-based bounds; fallback expanded player when element fullscreen is unavailable. |
| P1 | Library, manga format and settings navigation hid destinations beyond the edge without a clear affordance. | Route tabs wrap; settings categories use a visible two-column layout on phones. |
| P2 | Search scrolled its input and close action away and wasted narrow-screen space on a wrapped heading and keyboard hints. | Dedicated scroll region for results, fixed input/header/actions, compact mobile title and desktop-only keyboard footer. |
| P2 | Several reader controls were 30–36 px, and small header buttons dropped to 40 px. | 44 px reader/header targets, no shrinking of page arrows, larger password/chip/section-link targets. Search remains available from the bottom bar and Browse menu when its duplicate header control is hidden. |
| P2 | A minimum-height player box expanded its 16:9 width beyond a small phone; episode/fullscreen actions clipped. | Explicit width constraint; additional control row below 380 px; episode button available in the player toolbar. |
| P2 | History/resume data with no saved titles produced a misleading No matching titles / Clear filters state. | Reuse the existing empty-library discovery state. |
| P2 | Account close controls and device safe areas needed stronger handling. | Sticky account header; safe-area and focused-content scroll padding; reader edge offsets use safe-area insets. |

The 44 px target changes improve touch usability (WCAG enhanced target-size guidance); targets below 44 px alone do not establish an AA violation. Existing semantic labels and keyboard support were retained.

## Verification

- Chromium-based in-app browser: 320×568, 390×844, 844×390, a 320×400 short-viewport check, and 1280×720 desktop.
- Exercised menu navigation, search input/results, settings category switching, modal dismissal, subtitle scroll buttons, episode sheet access, and native fullscreen sheet placement. Checked geometry to catch clipped controls.
- 80 frontend tests pass, including new regressions for fullscreen fallback/portals, scroll cues, Browse-to-Search, and empty saved lists with history. Production TypeScript/Vite build and repository lint pass.
- Core token contrast ratios: body/canvas 15.73:1; secondary text/panel 7.76:1; primary action 5.50:1; action hover 4.72:1; selected text/fill 7.39:1. These checks do not certify every image, transparency combination or third-party embed.
- Source scan found no disabled zoom, paste blocking or `transition: all` in the app source. The design detector's two typography advisories concern established project fonts and are not functional defects.

Screenshots and detailed tool logs from this run are retained locally under `.tmp/mobile-player/` and `.tmp/mobile-app/`. Key accepted captures include `01-before-subtitles.jpg`, `03-after-portrait.jpg`, `04-after-small-phone.jpg`, `06-after-landscape-settings.jpg`, `13-after-search-short.jpg`, `15-after-reader-settings.jpg`, and `16-final-settings.jpg`.

## Limits and follow-up

Physical iPhone/Safari and Android touch gestures, software-keyboard behavior, VoiceOver/TalkBack, and OS text enlargement still require device testing. The short-height browser check approximates reduced available space; it is not a real software keyboard test. Screenshots establish layout, not touch gesture correctness or complete accessibility compliance.

Catalog video can depend on external provider availability. Image-only manga editions may have no text transcript; that limitation is displayed by the reader and cannot be solved by inventing source text. The existing large main/HLS bundles are a separate performance follow-up.

Recommended follow-up is physical-device accessibility testing, targeted optimization of existing bundles if measured load times warrant it, and a final mobile polish pass after device findings.
