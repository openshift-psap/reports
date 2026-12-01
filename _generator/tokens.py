#!/usr/bin/env python3
"""List or revoke viewing tokens. Issue new tokens through the report hub UI."""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))
import psap_report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="List your tokens (maintainers see all)")
    revoke = commands.add_parser("revoke", help="Revoke a token by its listed prefix")
    revoke.add_argument("prefix")
    args = parser.parse_args(argv)
    try:
        credential = psap_report.get_token()
        url = psap_report.API + "/tokens"
        if args.command == "revoke":
            psap_report.request(url, "DELETE", {"prefix": args.prefix}, token=credential)
            print("Token revoked.")
        else:
            print(json.dumps(psap_report.request(url, token=credential)["tokens"], indent=2))
    except psap_report.ReportError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
