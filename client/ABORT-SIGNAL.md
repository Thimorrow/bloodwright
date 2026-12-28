# Cancelling DOM actions and reads

Actions and reads on `Page`, `Frame` and `Locator` accept `signal`. An `ElementHandle` action which forwards its options to the page also honors it.

```js
const controller = new AbortController();
const filled = page.locator('#name').fill('Ada', { signal: controller.signal });
controller.abort(new Error('no longer needed'));
await filled; // rejects with AbortError, error.cause is the reason
```

- An aborted signal rejects before any command is sent. A signal does not disable the timeout.
- During an operation, no further command starts after the abort. A command already in the browser settles first, for at most one second. Its effect can therefore remain although the call rejects.
- Held keys and the mouse button of a drag are released, late handles are disposed, and the abort listener is removed. Releasing the button over the drag source can produce a click there.
- Handlers from `addLocatorHandler()` keep running after the action which triggered them was cancelled.

## Implementation

[abort.js](abort.js) keeps the signal in an asynchronous scope. `Page` checks it when a command leaves the driver queue, not when it is queued. Wrap a new operation in `abortable()`, use `pause()` between attempts, and `settled()` around a section with its own cleanup. Cleanup commands belong in the list in that file.

Native waits cannot be interrupted. With a signal, keyboard input, uploads, drags, `evaluate()`, `evaluateHandle()` and `elementHandle()` wait in the client instead.

## Limits

- `innerText`, `innerHTML`, `isChecked`, `isEnabled`, `isDisabled` and `isEditable` wait for a missing element only with a signal, or on a locator inside a frame. Otherwise they still observe the page once.
- A page function which already runs cannot be stopped. A renderer which blocks for over a second can still apply the one command it received.
- If the target disappears between the client's check and the native focus or upload command, that command can wait up to its own timeout.
- `screenshot()`, navigation, `setContent()`, `ElementHandle` reads and `FileChooser.setFiles()` are not covered here.
