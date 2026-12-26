"""Per-file disposition of the remaining pinned specs, never an execution allowlist.

local-candidate means suitable for a separate, bounded fixture comparison,
not that the file has run. "adapter" refers to our offline comparison harness,
not necessarily to a missing public API. The earlier exclusions take priority.
"""

DECISIONS = {}


def group(directory, status, reason, names):
    for name in names.split():
        path = f'{directory}/{name}.spec.ts'
        if path in DECISIONS:
            raise ValueError(f'Duplicate disposition: {path}')
        DECISIONS[path] = status, reason


group('page', 'local-candidate', 'local pointer actions and action deadlines', '''
    page-click-during-navigation page-click-timeout-1 page-click-timeout-2
    page-click-timeout-3 page-click-timeout-4 page-add-locator-handler page-mouse
''')
group('page', 'local-candidate', 'local DOM callbacks and event delivery', '''
    page-add-init-script-callback page-evaluate-callback page-evaluate-no-stall
    page-listeners page-transition page-basic page-click-react
''')
group('page', 'local-candidate', 'loopback routing and document lifecycle', '''
    network-post-data page-event-load page-event-network page-network-idle
    page-request-fallback page-set-extra-http-headers page-wait-for-load-state
    page-wait-for-request page-wait-for-response page-wait-for-url frame-goto
''')
group('page', 'adapter', 'requires additional platform, channel or browser-version fixtures', '''
    elementhandle-wait-for-element-state locator-misc-2 page-focus page-drag selectors-misc selectors-role
''')
group('page', 'adapter', 'uses file assets, chooser or worker scripts outside the current fixture set', '''
    locator-misc-1 page-filechooser page-network-sizes page-request-intercept retarget workers
''')
group('page', 'adapter', 'dedicated screenshot expectations and platform settings', 'elementhandle-screenshot')
group('page', 'adapter', 'needs GC or private object accounting', 'page-leaks page-request-gc')
group('page', 'adapter', 'requires HTTPS server fixtures', 'page-autowaiting-no-hang page-wait-for-navigation')
group('page', 'local-candidate', 'isolated origin storage', 'page-cache-storage page-localstorage')

group('image_tools', 'upstream-only', 'compares images through the upstream image tools', 'fixtures')
group('library', 'upstream-only', 'imports upstream implementation internals directly', '''
    unit/clock unit/code-frame unit/json-schema unit/sequence unit/serialized-fs unit/timeout-runner
    component-parser css-parser locator-parser
''')
group('library', 'excluded', 'launch, shutdown, connection or environment management', '''
    browser-server browsers-path chromium/launcher launcher multiclient playwright-client signals
    browsercontext-reuse page-event-crash
''')
group('library', 'excluded', 'proxy, permission or headed session required', '''
    headful geolocation inspector/cli-codegen-csharp
''')
group('library', 'adapter', 'inspector UI or generated CLI subproject with separate child lifecycle', '''
    inspector/cli-codegen-2 inspector/cli-codegen-aria inspector/cli-codegen-java
    inspector/cli-codegen-pick-locator inspector/cli-codegen-pytest inspector/cli-codegen-python-async
    inspector/cli-codegen-python inspector/cli-codegen-test inspector/console-api inspector/pause inspector/title
''')
group('library', 'adapter', 'recording, capture or artifact fixture', '''
    coverage chromium/js-coverage downloads-path har-websocket pdf screencast-actions screencast-overlay
    screenshot video
''')
group('library', 'adapter', 'engine, channel or private inspector protocol', '''
    browser channels chromium/bfcache chromium/session debugger heap logger page-clock.frozen webmcp-disabled
''')
group('library', 'adapter', 'additional loopback networking, WebSocket or worker fixture', '''
    browsercontext-fetch-happy-eyeballs browsercontext-locale browsercontext-network-event
    browsercontext-page-event favicon route-web-socket shared-worker unroute-behavior web-socket
''')
group('library', 'adapter', 'custom fixture script or selector engine asset', 'browsercontext-add-init-script selectors-register')
group('library', 'local-candidate', 'synthetic browser context and rendering', '''
    browsercontext-device browsercontext-dsf browsercontext-events browsercontext-fetch-algorithms
    browsercontext-set-extra-http-headers browsercontext-strict browsercontext-timezone-id
    browsercontext-viewport emulation-focus hit-target locator-dispatchevent-touch locator-highlight page-close tap
''')

group('playwright-test', 'adapter', 'interactive UI, watch process or trace viewer', '''
    ui-mode-test-attachments ui-mode-test-filters ui-mode-test-network-tab ui-mode-test-progress
    ui-mode-test-run ui-mode-test-screencast ui-mode-test-shortcut ui-mode-test-source
    ui-mode-test-tree ui-mode-test-update ui-mode-test-watch ui-mode-trace watch
''')
group('playwright-test', 'excluded', 'controls processes, repository state or executable child projects', '''
    esm exit-code only-changed playwright.reuse.browser runner update-aria-snapshot worker-index
''')
group('playwright-test', 'adapter', 'generated nested projects, resolver, compiler or web server setup', '''
    babel cache config coverage loader resolver types types-2 playwright.config
''')
group('playwright-test', 'adapter', 'nested traces, snapshots, artifacts or API fixtures', '''
    aria-snapshot-file golden playwright.artifacts playwright.fetch playwright.trace
    playwright.unhandled snapshot-path-template test-step
''')
group('playwright-test', 'adapter', 'requires real blob report creation and merge', '''
    reporter-base reporter-dot reporter-junit reporter-line reporter-list reporter-only-failures reporter
''')
group('playwright-test', 'adapter', 'custom reporter lifecycle or child output contract', '''
    reporter-perfetto reporter-preprocess fit-to-width
''')
group('playwright-test', 'local-candidate', 'synthetic projects through the inline runner, requires paired reference host', '''
    access-data basic command-line-filter deps expect-configure expect-poll expect-soft expect-to-pass
    fixture-errors fixtures gitignore hooks list-mode match-grep max-failures override-timeout
    repeat-each reporter-attachment reporter-json reporter-onend retry shard shuffle stdio test-extend
    test-grep test-ignore test-info test-list test-locks test-modifiers test-output-dir test-parallel
    test-serial test-tag test-use timeout
''')

group('mcp', 'excluded', 'process control, profile, clipboard, endpoint or developer session', '''
    annotate cdp cli-endpoint cli-isolated cli-killall cli-persistent cli-run-code clipboard crash
    dashboard devtools file-paths headed mcp-server-bind profile-lock sse
''')
group('mcp', 'adapter', 'tool host with isolated state, files or downloads required', '''
    cli-cookies cli-drag cli-storage cli-webstorage cookies files init-script output-max-size pdf
    roots screenshot session-log snapshot-mode storage tracing video webstorage
''')
group('mcp', 'adapter', 'test project orchestration, agent tools or extended capabilities', '''
    cli-test generator planner recorder seed-default-project test-list test-run
    test-setup webmcp-dynamic
''')
group('mcp', 'local-candidate', 'loopback MCP or CLI interactions, requires paired tool host', '''
    autowait cli-emulation cli-find cli-help cli-keyboard cli-mouse cli-navigation cli-network-offline
    cli-parsing click device dialogs emulation find form idle-timeout iframes mouse network-offline
    semver tabs timeouts type validation verify wait
''')
