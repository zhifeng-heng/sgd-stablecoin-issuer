#!/usr/bin/env python3
"""Turns Parameter Store values into the stack's env file. Runs on the AWS host (vanda-up.sh).

Reads the JSON printed by `aws ssm get-parameters-by-path --with-decryption --output json` on stdin
and writes KEY='value' lines on stdout, for docker compose to read as its .env file.

- The variable name is the last part of each parameter name: /vanda/sandbox/RPC_URL -> RPC_URL.
- Values go in single quotes, which docker compose reads literally: no ${...} expansion and no
  escapes, so '$', '#', '"' and '\\' are all safe. A value with a single quote or a line break
  cannot be written that way and is refused.
- Arguments name variables that must be present and non-empty.
- Error messages name the variable, never its value.
"""
import json
import re
import sys

NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")


def fail(message):
    sys.stderr.write(f"ssm-to-env: {message}\n")
    sys.exit(1)


def main():
    try:
        parameters = json.load(sys.stdin).get("Parameters", [])
    except ValueError:
        fail("the input is not the JSON answer of get-parameters-by-path")
    values = {}
    for parameter in parameters:
        name = parameter["Name"].rsplit("/", 1)[-1]
        value = parameter.get("Value", "")
        if not NAME.match(name):
            fail(f"parameter {parameter['Name']}: the last part must be an UPPER_CASE variable name")
        if "'" in value or "\n" in value or "\r" in value:
            fail(f"{name}: the value contains a single quote or a line break, which the env file cannot hold")
        values[name] = value
    missing = [name for name in sys.argv[1:] if not values.get(name)]
    if missing:
        fail("missing or empty in Parameter Store: " + ", ".join(missing) + " (run scripts/aws/put-secrets.mjs)")
    for name in sorted(values):
        sys.stdout.write(f"{name}='{values[name]}'\n")


if __name__ == "__main__":
    main()
