import unittest

from gap_errors import fingerprint


class GapErrorsTest(unittest.TestCase):
    def test_module_ignores_importer_and_require_stack(self):
        self.assertEqual(fingerprint(
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@scope/lib' imported from /repo/a.spec.ts"
        ), fingerprint("Error: Cannot find module '@scope/lib'\nRequire stack:\n- /repo/b.spec.ts"))
        self.assertNotEqual(fingerprint("Error: Cannot find module './a'"),
                            fingerprint("Error: Cannot find module './b'"))

    def test_module_path_keeps_filename(self):
        self.assertNotEqual(fingerprint("Error: Cannot find module '/tmp/a.js'"),
                            fingerprint("Error: Cannot find module '/tmp/b.js'"))
        self.assertEqual(fingerprint("Error: Cannot find module '/tmp/run-1/a.js'"),
                         fingerprint("Error: Cannot find module '/tmp/run-2/a.js'"))

    def test_fixture_validation_and_resolution(self):
        self.assertEqual(fingerprint('Test has unknown parameter "server".\n    at a.spec.ts:1:2'),
                         fingerprint('Error: Unknown fixture "server" requested by beforeEach'))
        self.assertEqual(fingerprint('Error: Fixture "user" depends on unknown fixture "db"'), 'fixture: db')

    def test_methods_and_members(self):
        self.assertEqual(fingerprint('TypeError: page.route is not a function\n    at run (a.ts:2:3)'),
                         'method: page.route')
        self.assertNotEqual(fingerprint('TypeError: page.route is not a function'),
                            fingerprint('TypeError: context.route is not a function'))
        self.assertEqual(fingerprint("TypeError: Cannot read properties of undefined (reading 'click')"),
                         'member: undefined.click')

    def test_run_noise(self):
        def diagnostic(n):
            return (f'2026-01-01T01:02:0{n}.123Z page.goto: http://localhost:400{n}/login '
                    f'failed after {n}00ms in /tmp/blood-{n}/trace.zip\nCall log:\n  - attempt {n}')
        self.assertEqual(fingerprint(diagnostic(1)), fingerprint(diagnostic(2)))
        self.assertNotEqual(fingerprint(diagnostic(1)), fingerprint(diagnostic(1).replace('login', 'logout')))

    def test_assertion_details(self):
        error = 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 404'
        self.assertEqual(fingerprint(error), fingerprint(error.replace('404', '\x1b[31m404\x1b[39m') +
                                                        '\n    at /repo/b.spec.ts:3:9'))
        for changed in (error.replace('404', '500'), error.replace('toBe', 'not.toBe')):
            self.assertNotEqual(fingerprint(error), fingerprint(changed))

    def test_mcp_tools_are_distinct(self):
        wrapper = 'Error: Unexpected MCP error: ### Error\nUnsupported MCP tool: '
        self.assertEqual(fingerprint(wrapper + 'browser_route'), 'MCP tool: browser_route')
        self.assertNotEqual(fingerprint(wrapper + 'browser_route'), fingerprint(wrapper + 'browser_evaluate'))

    def test_fallback(self):
        self.assertEqual(fingerprint(' \n\x1b[0m'), 'no diagnostic')
        self.assertLessEqual(len(fingerprint('failure ' * 100)), 160)


if __name__ == '__main__':
    unittest.main()
