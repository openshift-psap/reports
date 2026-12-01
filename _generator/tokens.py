#!/usr/bin/env python3
"""Manage report-scoped viewing tokens through the authorized hub API."""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))
import psap_report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    generate = commands.add_parser("generate", help="Issue a read-only scoped token")
    generate.add_argument("--report-id", action="append", required=True, help="Stable report ID; repeat for multiple reports")
    generate.add_argument("--group", default="everyone")
    generate.add_argument("--days", type=int, default=7, help="Lifetime in days; 0 means no expiry")
    generate.add_argument("note", nargs="*", help="Token description")
    commands.add_parser("list", help="List your tokens (maintainers see all)")
    revoke = commands.add_parser("revoke", help="Revoke a token by its listed prefix")
    revoke.add_argument("prefix")
    args = parser.parse_args(argv)
    try:
        credential = psap_report.get_token()
        url = psap_report.API + "/tokens"
        if args.command == "generate":
            # There is no direct S3 writer: the API validates ownership and scope.
            result = psap_report.request(url, "POST", {
                "reportIds": args.report_id, "group": args.group,
                "note": " ".join(args.note) or f"{args.group} access", "lifetimeDays": args.days,
            }, token=credential)
            print("Read-only access to all published historical and future versions:")
            print("\n".join(result["reportIds"]))
            print(f"Expires: {result['expires'] or 'Never'}")
            print(f"Token (shown once): {result['token']}")
        elif args.command == "revoke":
            psap_report.request(url, "DELETE", {"prefix": args.prefix}, token=credential)
            print("Token revoked.")
        else:
            print(json.dumps(psap_report.request(url, token=credential)["tokens"], indent=2))
    except psap_report.ReportError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
