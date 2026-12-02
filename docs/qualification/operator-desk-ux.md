# Operator desk UX audit

Reviewed the cross-project queue, ticket reader, compose controls, navigation, project filter and settings in the German and English web desk. Measurements used a signed-in operator and synthetic mail on an isolated installation. Pixel values are CSS pixels from the top of the viewport to the first message card on the same ticket.

| Viewport | Before | After | Main change |
| --- | ---: | ---: | --- |
| Desktop, 1440 × 900 | 295 | 255 | The title, pane controls, primary next-ticket action and secondary tools fit in a single command bar. |
| Portrait tablet, 820 × 1180 | 672 | 224 | Secondary ticket tools now open through Details at single-pane widths, independently of screen height. |
| Phone, 390 × 844 | 311 | 209 | Opening a ticket leaves the list filters with the inbox. Back restores access to them. |

The ticket subject now has greater visual weight than the sender. The project badge sits under the subject, and the selected ticket has a leading accent. A surface around each message separates reading from composing. On touch devices the principal reading actions have a 44-pixel minimum target. On a narrow composer the sender and recipient have their own line above the send actions.

The mobile navigation puts Inbox first and moves Overview into More. This preserves quick access to overdue tickets, notifications and settings and gives German tab labels more space. The project picker adapts to viewport edges, scrolls with a long list, and restores keyboard focus when dismissed.

A second pass using WebKit with touch input placed the first message at 225 pixels on the phone and 240 pixels on the portrait tablet. At 320, 390 and 820 pixels the page width matched the viewport.

## Verification

The layout suite covers long-message scrolling, keyboard resizing, collapsed panes, a tall portrait tablet, compact settings and the German navigation. The project picker has a regression check at 320 pixels. The accessibility suite scans the desk and settings in both appearances. Real-device use with VoiceOver, the on-screen keyboard and browser chrome is a separate manual check.
