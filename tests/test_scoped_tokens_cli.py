import contextlib
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("scoped_tokens_cli", ROOT / "_generator/tokens.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class ScopedTokensCLI(unittest.TestCase):
    def test_issuance_and_retired_commands_never_contact_backend(self):
        for argv in [["generate"], ["generate", "--report-id", "a"], ["rotate"], ["migrate-hashes"]]:
            with patch.object(cli.psap_report, "get_token") as login, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                cli.main(argv)
            login.assert_not_called()

    def test_revoke_and_listing_use_same_authorization_boundary(self):
        with patch.object(cli.psap_report, "get_token", return_value="credential"), \
                patch.object(cli.psap_report, "request", return_value={"tokens": []}) as request, \
                contextlib.redirect_stdout(io.StringIO()):
            cli.main(["revoke", "displayed-prefix"])
            self.assertEqual(request.call_args.args[1:], ("DELETE", {"prefix": "displayed-prefix"}))
            cli.main(["list"])
            self.assertEqual(request.call_args.kwargs, {"token": "credential"})


if __name__ == "__main__":
    unittest.main()
