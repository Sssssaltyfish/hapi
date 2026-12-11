#!/usr/bin/env python3
"""List an Anthropic-compatible gateway's models using the wrapper's environment."""
import json
import os
import sys
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def list_models():
    endpoint = os.environ["ANTHROPIC_BASE_URL"].rstrip("/") + "/v1/models"
    headers = {"anthropic-version": "2023-06-01"}
    if token := os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        headers["Authorization"] = "Bearer " + token
    if key := os.environ.get("ANTHROPIC_API_KEY"):
        headers["x-api-key"] = key
    client = build_opener(NoRedirect)
    params = {"limit": "1000"}
    models = {}
    cursors = set()
    while True:
        request = Request(endpoint + "?" + urlencode(params), headers=headers)
        with client.open(request, timeout=5) as response:
            page = json.load(response)
        for row in page["data"]:
            model = row["id"]
            if model not in models:
                models[model] = {"id": model, "display_name": row.get("display_name") or model}
        if not page.get("has_more"):
            return list(models.values())
        cursor = page["last_id"]
        if not cursor or cursor in cursors:
            raise ValueError("Model listing returned a repeated or empty cursor")
        cursors.add(cursor)
        params["after_id"] = cursor


if __name__ == "__main__":
    json.dump(list_models(), sys.stdout)
