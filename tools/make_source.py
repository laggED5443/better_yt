#!/usr/bin/env python3
"""Writes the SideStore source (source.json) for a freshly built BetterYT.ipa. Run in CI.

usage: make_source.py BetterYT.ipa OWNER/REPO TAG NOTES > source.json

Name, version and privacy keys are read from the .ipa itself: SideStore refuses an install when
the source and the app disagree on the version, size, hash or declared permissions.
"""
import datetime
import hashlib
import json
import os
import plistlib
import sys
import zipfile


def main():
    ipa, repo, tag, notes = sys.argv[1:5]
    with zipfile.ZipFile(ipa) as z:
        info = plistlib.loads(z.read("Payload/BetterYT.app/Info.plist"))
    with open(ipa, "rb") as f:
        sha256 = hashlib.sha256(f.read()).hexdigest()

    release = f"https://github.com/{repo}/releases/download/{tag}"
    icon = f"{release}/icon.png"
    privacy = {k: v for k, v in info.items() if k.startswith("NS") and k.endswith("UsageDescription")}
    source = {
        "name": "BetterYT",
        "identifier": f"{info['CFBundleIdentifier']}.source",
        "iconURL": icon,
        "apps": [{
            "name": info["CFBundleDisplayName"],
            "bundleIdentifier": info["CFBundleIdentifier"],
            "developerName": repo.split("/")[0],
            "localizedDescription": "YouTube without ads, with YouTube's own player in fullscreen.",
            "iconURL": icon,
            "category": "entertainment",
            "versions": [{
                "version": info["CFBundleShortVersionString"],
                "buildVersion": info["CFBundleVersion"],
                "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "localizedDescription": notes,
                "downloadURL": f"{release}/{os.path.basename(ipa)}",
                "size": os.path.getsize(ipa),
                "sha256": sha256,
                "minOSVersion": info["MinimumOSVersion"],
            }],
            "appPermissions": {"entitlements": [], "privacy": privacy},
        }],
        "news": [],
    }
    json.dump(source, sys.stdout, indent=2, ensure_ascii=False)
    print()


if __name__ == "__main__":
    main()
