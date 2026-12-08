# Publishing Android updates

The stable APK filename is `voicecut-studio-for-blinds-latest.apk`. Once the
latest **published, non-prerelease** GitHub release contains that asset, its
stable URL is:

https://github.com/Mahicouragw/Voice-cut-video-editor-for-blinnds/releases/latest/download/voicecut-studio-for-blinds-latest.apk

Do not rename an old APK or change the tag to pretend it is an update. Android
uses the package ID, signing certificate and internal version code, not the
filename. The app also uses a higher version code to decide whether to offer an
update. This repository's existing distributed APK uses the VoiceCut debug
signing certificate; the debug keystore is public and is not a secure private
production signing identity. Changing signing identities breaks in-place
updates for existing installations unless a valid Android key-rotation path is
used.

To make an update available:

1. Build and test the APK, including a same-signature update over the previous
   release. Verify the package ID, version name, version code, signer, and
   installation and launch before publishing. The version code must be higher
   than the previous release and the version name must match the release tag.
2. Create a **draft** GitHub Release with a tag such as `v2.43.7`. Upload the
   verified APK with the exact filename above. If you use another asset name,
   the stable link will not work. Publish the draft only after upload and
   verification; the publish event triggers the website workflow.
3. Wait for **Test and deploy website** to pass. It inspects the APK and signer
   and prepares the site's update manifest automatically. It checks against
   the certificate of the existing 2.43.4 release. It does not perform a physical-device
   test. If no properly named asset exists, it keeps the checked-in 2.43.4
   manifest rather than advertising a nonexistent file. A rejected APK stops
   the deployment rather than being offered.
4. On a test phone with an older compatible build, check for updates, confirm
   the displayed version, download, and complete Android's installer prompt.
   Verify launch and that projects are intact. Do not uninstall to get around
   a signature mismatch: uninstalling can erase local projects.

A stable URL changes target as soon as GitHub's latest release changes. Release
managers must never mark an unverified release as latest or replace its APK
with an unverified file. Publishing the release without the stable asset, or a
failed Pages deployment, prevents the automatic update flow. The installed
wrapper only checks when it starts or when the user requests a check. The
updated wrapper prepares a download when it detects an update, but Android
still requires the user to approve installation. Older installed wrappers need
to receive this wrapper update before automatic pre-download is available.

## Building a candidate in GitHub Actions

Open **Actions → Android test APK and optional signed AAB → Run workflow**,
select the branch or commit containing your desired app, check **release
candidate**, and enter the intended version name and a higher version code.
Download the `voicecut-update-apk-candidate` artifact when the run succeeds;
it contains the required fixed-name APK. The workflow verifies the package,
version and the existing 2.43.4 signing certificate, and tests an in-place
upgrade and launch on an Android emulator. Test the candidate on a physical
device before attaching it to a release.
It does not publish a release automatically. Never use an untested candidate as
a production APK.

The 2.43.6/code 29 candidate was installed on a test phone, so subsequent
update candidates must use a version code above 29. The Android wrapper loads
the deployed website; building a new APK alone does not put branch-only web
audio fixes into that deployed website. Test the website change on the actual
intended origin before claiming that an installed APK contains the fix.
