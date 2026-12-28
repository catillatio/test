#!/usr/bin/env python3
"""Authenticate a protected recovery archive. Only the result goes to stdout."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import stat
import subprocess
import sys
import threading
import time
import zipfile

KEY_ENV = "KINGDOM_OWNER_AGE_IDENTITY"
REPO = "catillatio/test"
REPO_ID = 1422842538
BRANCH = "release/production"
MAX_ARCHIVE = 40 * 1024**3
CHUNK = 1024**2
HEX = re.compile(r"[0-9a-f]{64}")
RECIPIENT = re.compile(r"age1[a-z0-9]{58}")
IDENTITY = re.compile(r"AGE-SECRET-KEY-1[A-Z0-9]{58}")
NATIVE_ENV = {"PATH": os.defpath, "LC_ALL": "C", "TZ": "UTC"}

# Both modes validate the original worker report. Only promotion-compatible
# verification evaluates the separate signed eligibility receipt and deadline.
CHECK_MANIFEST = """
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [root,keyFile]=process.argv.slice(1);
const {checkJobReport}=await import(pathToFileURL(join(root,'deployment/release/protocol.mjs')));
const {recoveryOnly,encoded,manifest,manifestDigest,artifact,run,source,recipient}=JSON.parse(readFileSync(0,'utf8'));
const {request,report,backupKey}=manifest;
assert.equal(request.mode,'prepare');
assert.equal(request.reusable,true);
assert.equal(request.sha,source);
assert.equal(request.backupRecipient,recipient);
assert.ok(request.jobId.startsWith('gh_'+run.id+'_'+run.run_attempt+'_'));
assert.equal(backupKey,'kingdom-releases/'+source+'/'+request.jobId+'/realm.dump.age');
assert.equal(Object.hasOwn(request,'urls'),false);
checkJobReport(report,request);
if(!recoveryOnly){
 const {archiveVerificationDeadline}=await import(pathToFileURL(join(root,'deployment/release/rehearsal.mjs')));
 const {signed,cutoff}=archiveVerificationDeadline(encoded,readFileSync(keyFile,'utf8'),{
  input:{runId:String(run.id),attempt:String(run.run_attempt)},
  recovery:{id:String(artifact.id),digest:artifact.digest,bytes:artifact.size_in_bytes}
 },source);
 assert.equal(signed.manifestDigest,manifestDigest);
 assert.equal(signed.createdAt,request.createdAt);
 assert.equal(signed.jobId,request.jobId);
 process.stdout.write(String(cutoff));
}
"""


def require(condition):
    if not condition:
        raise ValueError("verification failed")


def read_small(path, limit=100_000):
    with Path(path).open("rb") as stream:
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit)
    return data


def github_bindings(artifact, run, source, recovery_only):
    require(re.fullmatch(r"[0-9a-f]{40}", source) is not None)
    require(type(artifact["id"]) is int and artifact["id"] > 0)
    require(type(run["id"]) is int and run["id"] > 0)
    require(type(run["run_attempt"]) is int and run["run_attempt"] > 0)
    require(run["path"] == ".github/workflows/production-release.yml")
    conclusions = ("success", "failure") if recovery_only else ("success",)
    require(run["status"] == "completed" and run["conclusion"] in conclusions)
    require(run["event"] == "workflow_dispatch" and run["head_branch"] == BRANCH)
    require(run["head_sha"] == source)
    for repository in (run["repository"], run["head_repository"]):
        require(repository["id"] == REPO_ID and repository["full_name"] == REPO)
    require(artifact["name"] == f"kingdom-recovery-{run['id']}-{run['run_attempt']}")
    require(artifact["expired"] is False)
    expires = datetime.fromisoformat(artifact["expires_at"].replace("Z", "+00:00"))
    require(expires > datetime.now(timezone.utc))
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", artifact["digest"]) is not None)
    require(type(artifact["size_in_bytes"]) is int and 0 < artifact["size_in_bytes"] <= MAX_ARCHIVE)
    found = artifact["workflow_run"]
    require(found["id"] == run["id"] and found["head_branch"] == BRANCH)
    require(found["head_sha"] == source)
    require(found["repository_id"] == REPO_ID and found["head_repository_id"] == REPO_ID)


def stream_hash(stream, expected_size, deadline):
    digest = hashlib.sha256()
    size = 0
    while data := stream.read(CHUNK):
        require(time.monotonic() < deadline)
        size += len(data)
        require(size <= expected_size)
        digest.update(data)
    require(size == expected_size and time.monotonic() < deadline)
    return digest.hexdigest()


def release_inputs(archive, artifact, run, args):
    require(len(archive.infolist()) == 2)
    manifest_name = next(name for name in archive.namelist() if name in (
        "backup-manifest.json", ".release-artifacts/backup-manifest.json"
    ))
    dump_name = manifest_name.replace("backup-manifest.json", "realm.dump.age")
    require(sorted(archive.namelist()) == sorted([manifest_name, dump_name]))
    for entry in archive.infolist():
        require(not entry.is_dir() and not entry.flag_bits & 1)
    require(0 < archive.getinfo(manifest_name).file_size <= 100_000)
    raw = archive.read(manifest_name)
    manifest = json.loads(raw)
    backup = manifest["report"]["backup"]
    require(0 < backup["bytes"] < backup["encryptedBytes"] <= MAX_ARCHIVE)
    require(archive.getinfo(dump_name).file_size == backup["encryptedBytes"])
    require(RECIPIENT.fullmatch(args.recipient) is not None)
    payload = dict(recoveryOnly=args.recovery_only,
                   encoded=None if args.recovery_only else read_small(args.signed_receipt, 24_001).decode().strip(),
                   manifest=manifest, manifestDigest=hashlib.sha256(raw).hexdigest(),
                   run=run, artifact=artifact, source=args.source_sha, recipient=args.recipient)
    response = subprocess.run(
        [args.node, "--input-type=module", "-e", CHECK_MANIFEST, "--", args.release_root, args.verify_key or ""],
        input=json.dumps(payload).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=NATIVE_ENV, timeout=15, check=True,
    ).stdout
    if args.recovery_only:
        require(response == b"")
        return dump_name, manifest, None
    require(re.fullmatch(rb"[0-9]{13}", response) is not None)
    return dump_name, manifest, int(response) / 1000


def pg_version(program):
    version = subprocess.run([program, "--version"], stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env=NATIVE_ENV, check=True, timeout=5).stdout
    matched = re.fullmatch(rb"(pg_restore \(PostgreSQL\) 18\.[0-9]+)(?: [^\r\n]*)?\r?\n?", version)
    require(matched is not None)
    return matched[1].decode()


class IdentityVerificationError(Exception):
    def __init__(self, label):
        self.label = label


def identity_line(secret):
    if not secret or not secret.strip():
        raise IdentityVerificationError("IDENTITY_NOT_BOUND")
    if len(secret) > 4096:
        raise IdentityVerificationError("IDENTITY_FORMAT_INVALID")
    secret = secret.removeprefix("\ufeff")
    lines = [line.strip() for line in secret.splitlines() if line.strip() and not line.lstrip().startswith("#")]
    if len(lines) == 1 and RECIPIENT.fullmatch(lines[0]):
        raise IdentityVerificationError("IDENTITY_IS_PUBLIC_RECIPIENT")
    if any(r"\n" in line or r"\r" in line for line in lines):
        raise IdentityVerificationError("IDENTITY_LITERAL_NEWLINE")
    if len(lines) != 1 or not IDENTITY.fullmatch(lines[0]):
        raise IdentityVerificationError("IDENTITY_FORMAT_INVALID")
    return (lines[0] + "\n").encode("ascii")


def open_identity(args):
    key = identity_line(os.environ.pop(KEY_ENV, None))
    try:
        fd = os.memfd_create("age-verification-identity", os.MFD_CLOEXEC)
    except OSError:
        raise IdentityVerificationError("IDENTITY_DESCRIPTOR_ERROR") from None
    try:
        if os.write(fd, key) != len(key):
            raise IdentityVerificationError("IDENTITY_DESCRIPTOR_ERROR")
        os.lseek(fd, 0, os.SEEK_SET)
        path = f"/proc/self/fd/{fd}"
        try:
            native = subprocess.run(
                [args.age_keygen, "-y", path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=NATIVE_ENV, pass_fds=(fd,), check=False, timeout=5,
            )
        except subprocess.TimeoutExpired:
            raise IdentityVerificationError("NATIVE_AGE_TIMEOUT") from None
        except OSError:
            raise IdentityVerificationError("NATIVE_AGE_UNAVAILABLE") from None
        if native.returncode != 0:
            raise IdentityVerificationError("NATIVE_AGE_REJECTED")
        actual = native.stdout.decode("ascii", errors="replace").strip()
        if not RECIPIENT.fullmatch(actual):
            raise IdentityVerificationError("NATIVE_AGE_OUTPUT_INVALID")
        if actual != args.recipient:
            raise IdentityVerificationError("RECIPIENT_MISMATCH")
        os.lseek(fd, 0, os.SEEK_SET)
        return fd, path
    except BaseException as error:
        os.close(fd)
        if isinstance(error, OSError):
            raise IdentityVerificationError("IDENTITY_DESCRIPTOR_ERROR") from None
        raise


def verify_streams(archive, dump, backup, args, fd, key_path, deadline):
    encrypted, plaintext = hashlib.sha256(), hashlib.sha256()
    toc, faults = bytearray(), []
    children = []

    def stop():
        for child in children:
            if child.poll() is None:
                child.kill()

    require(deadline > time.monotonic())
    timeout = threading.Timer(deadline - time.monotonic(), stop)
    try:
        decrypt = subprocess.Popen(
            [args.age, "--decrypt", "--identity", key_path], pass_fds=(fd,), env=NATIVE_ENV,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        children.append(decrypt)
        native = subprocess.Popen(
            [args.pg_restore, "--list"], env=NATIVE_ENV, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        children.append(native)

        def feed():
            size = 0
            try:
                with archive.open(dump) as source, decrypt.stdin as sink:
                    while data := source.read(CHUNK):
                        size += len(data)
                        require(size <= backup["encryptedBytes"])
                        encrypted.update(data)
                        sink.write(data)
                require(size == backup["encryptedBytes"])
            except Exception:
                faults.append("ciphertext")
                stop()

        def read_toc():
            try:
                while data := native.stdout.read(65_536):
                    require(len(toc) + len(data) <= 4 * CHUNK)
                    toc.extend(data)
            except Exception:
                faults.append("native")
                stop()

        timeout.start()
        feeder = threading.Thread(target=feed)
        reader = threading.Thread(target=read_toc)
        feeder.start()
        reader.start()
        size, listing = 0, native.stdin
        try:
            while data := decrypt.stdout.read(CHUNK):
                size += len(data)
                require(size <= backup["bytes"])
                plaintext.update(data)
                if listing is not None:
                    try:
                        listing.write(data)
                    except BrokenPipeError:
                        # pg_restore --list reads the TOC, not all table data.
                        # Continue draining age to authenticate every byte.
                        try:
                            listing.close()
                        except BrokenPipeError:
                            pass
                        listing = None
            if listing is not None:
                try:
                    listing.close()
                except BrokenPipeError:
                    pass
        except BaseException:
            stop()
            raise
        finally:
            feeder.join()
            reader.join()
        require(decrypt.wait() == 0 and native.wait() == 0 and not faults)
        require(time.monotonic() < deadline and size == backup["bytes"])
        require(encrypted.hexdigest() == backup["encryptedSha256"])
        require(plaintext.hexdigest() == backup["sha256"])
        require(re.search(rb"^;\s+Compression: zstd$", toc, re.M) is not None)
        require(re.search(rb" TABLE public battles ", toc) is not None)
        for table in (b"battles", b"land_partial_settlements", b"economy_entries"):
            require(b" TABLE DATA public " + table + b" " in toc)
        return plaintext.hexdigest()
    finally:
        timeout.cancel()
        stop()
        for child in children:
            child.wait()
            for stream in (child.stdin, child.stdout):
                if stream is not None and not stream.closed:
                    stream.close()


def verify_recipient():
    parser = argparse.ArgumentParser(description="Check the bound identity against a proposed public recipient.")
    parser.add_argument("--recipient-only", dest="recipient", required=True)
    parser.add_argument("--age-keygen", default="age-keygen")
    args = parser.parse_args()
    try:
        if not RECIPIENT.fullmatch(args.recipient):
            raise IdentityVerificationError("RECIPIENT_FORMAT_INVALID")
        fd, _ = open_identity(args)
        os.close(fd)
        print(args.recipient)
        return 0
    except IdentityVerificationError as failure:
        print("VERIFICATION_FAILED " + failure.label, file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt):
        print("VERIFICATION_FAILED IDENTITY_CHECK", file=sys.stderr)
        return 1


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.argv[1:2] == ["--recipient-only"]:
        return verify_recipient()
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("archive", "artifact-metadata", "run-metadata", "release-root", "source-sha", "recipient"):
        p.add_argument("--" + name, required=True)
    p.add_argument("--recovery-only", action="store_true")
    p.add_argument("--signed-receipt")
    p.add_argument("--verify-key")
    for name in ("age", "age-keygen", "pg-restore", "node"):
        p.add_argument("--" + name, default=name)
    p.set_defaults(pg_restore="pg_restore")
    args = p.parse_args()
    deadline = time.monotonic() + 15 * 60
    stage = "TRUSTED_ARTIFACT"
    try:
        require((args.signed_receipt is None and args.verify_key is None) if args.recovery_only
                else bool(args.signed_receipt and args.verify_key))
        artifact = json.loads(read_small(args.artifact_metadata))
        run = json.loads(read_small(args.run_metadata))
        github_bindings(artifact, run, args.source_sha, args.recovery_only)
        with Path(args.archive).open("rb") as source:
            file = os.fstat(source.fileno())
            require(stat.S_ISREG(file.st_mode) and file.st_size == artifact["size_in_bytes"])
            zip_hash = stream_hash(source, file.st_size, deadline)
            require("sha256:" + zip_hash == artifact["digest"])
            source.seek(0)
            with zipfile.ZipFile(source) as archive:
                dump, manifest, cutoff = release_inputs(archive, artifact, run, args)
                if cutoff is not None:
                    deadline = min(deadline, time.monotonic() + cutoff - time.time())
                require(deadline > time.monotonic())
                stage = "POSTGRESQL_18"
                version = pg_version(args.pg_restore)
                stage = "IDENTITY_CHECK"
                fd, identity = open_identity(args)
                try:
                    stage = "AUTHENTICATED_ARCHIVE_AND_NATIVE_TOC"
                    backup = manifest["report"]["backup"]
                    plain_hash = verify_streams(archive, dump, backup, args, fd, identity, deadline)
                finally:
                    os.close(fd)
        request = manifest["request"]
        result = dict(
            artifactZipSha256=zip_hash, zipBytes=artifact["size_in_bytes"],
            sourceSha=request["sha"], jobId=request["jobId"],
            ciphertextSha256=backup["encryptedSha256"], ciphertextBytes=backup["encryptedBytes"],
            plaintextSha256=plain_hash, plaintextBytes=backup["bytes"],
            recipient=request["backupRecipient"], pgRestore=version,
        )
        if args.recovery_only:
            recovery = {key: request[key] for key in ("createdAt", "projectId", "environmentId",
                        "gameServiceId", "sourceHost", "sourceDatabase")}
            report = manifest["report"]
            recovery.update(sourceClusterDigest=report["sourceClusterDigest"],
                            sourceState=report["rehearsal"]["sourceState"],
                            preservationSha256=report["restoredCopy"]["sha256"])
            result = dict(protocol="kingdom-recovery-archive-authentication-v1",
                          runId=str(run["id"]), attempt=str(run["run_attempt"]),
                          artifactId=str(artifact["id"]), authentication=result, recovery=recovery)
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except IdentityVerificationError as failure:
        print("VERIFICATION_FAILED " + failure.label, file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt):
        print("VERIFICATION_FAILED " + stage, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
