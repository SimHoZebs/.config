#!/usr/bin/env python3
"""Read-only Thunderbird mbox search/read. Stdlib only, never writes to the profile."""
import argparse, configparser, os, re, sys
from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path

def _has_mail(p):
    try:
        return any((p / sub).is_dir() and any(f.is_file() and f.stat().st_size > 0
                   for f in (p / sub).rglob("*") if not f.name.endswith(".msf"))
                   for sub in ("ImapMail", "Mail"))
    except Exception:
        return False

def profile_dirs():
    home = Path.home()
    roots = [home / ".thunderbird",
             home / ".var/app/org.mozilla.thunderbird/.thunderbird",
             home / "snap/thunderbird/common/.thunderbird"]
    ranked = []  # (priority, path); lower priority number first
    for root in roots:
        if not root.is_dir():
            continue
        cands = {}  # path -> priority; lower priority number first
        def add_candidate(path, priority):
            cands.setdefault(path, priority)

        # installs.ini names the running install's profile as a relative path.
        installs = root / "installs.ini"
        if installs.is_file():
            cp = configparser.ConfigParser(interpolation=None)
            cp.read(installs)
            for sec in cp.sections():
                default = cp.get(sec, "Default", fallback="").strip()
                if default:
                    add_candidate(Path(default) if os.path.isabs(default) else root / default, 0)

        # profiles.ini uses Path plus Default=1 for the user's chosen default.
        profiles = root / "profiles.ini"
        if profiles.is_file():
            cp = configparser.ConfigParser(interpolation=None)
            cp.read(profiles)
            for sec in cp.sections():
                p = cp.get(sec, "Path", fallback="").strip()
                if p:
                    priority = 1 if cp.get(sec, "Default", fallback="0") == "1" else 2
                    add_candidate(Path(p) if os.path.isabs(p) else root / p, priority)

        for pattern in ("*.default*", "Profiles/*.default*"):
            for p in root.glob(pattern):
                if p.is_dir():
                    add_candidate(p, 3)
        for cand, prio in cands.items():
            if cand.is_dir():
                ranked.append((prio if _has_mail(cand) else prio + 10, cand))
    ranked.sort(key=lambda t: t[0])
    return [p for _, p in ranked]

def parse_after(value):
    if not value:
        return None
    value = value.strip()
    try:
        m = re.fullmatch(r"(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?", value)
        if m:
            year, month, day = (int(g) if g else 1 for g in m.groups())
            dt = datetime(year, month, day)
        else:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid --after date: {value}") from exc

def mbox_files(profile):
    for sub in ("ImapMail", "Mail"):
        base = profile / sub
        if base.is_dir():
            for p in sorted(base.rglob("*")):
                if p.is_file() and not p.name.endswith((".msf", ".dat", ".sqlite")) and p.stat().st_size > 0:
                    yield p

def iter_messages(path):
    """Yield (index, parsed_message, raw_bytes_without_From_line). Custom split: no lock/flush risk."""
    data = path.read_bytes()
    starts = [0] if data.startswith(b"From ") else []
    for m in re.finditer(rb"(?m)^From \S+.*?$\n", data):
        if m.start() not in starts:
            starts.append(m.start())
    starts.sort()
    for i, s in enumerate(starts):
        e = starts[i + 1] if i + 1 < len(starts) else len(data)
        chunk = data[s:e]
        nl = chunk.find(b"\n")
        raw = chunk[nl + 1:] if nl >= 0 else b""
        try:
            msg = BytesParser(policy=policy.default).parsebytes(raw)
        except Exception:
            continue
        yield i, msg, raw

class _Text(HTMLParser):
    def __init__(self): super().__init__(); self.parts = []; self.skip = 0
    def handle_starttag(self, tag, attrs):
        if tag in ("style", "script"): self.skip += 1
    def handle_endtag(self, tag):
        if tag in ("style", "script") and self.skip: self.skip -= 1
    def handle_data(self, d):
        if not self.skip and d.strip() and not d.lstrip().startswith(("&#", "@", "{", "}")):
            self.parts.append(d.strip())

def body_text(msg):
    plain = html = None
    for part in msg.walk():
        if part.get_content_maintype() == "multipart": continue
        if part.get_content_disposition() == "attachment": continue
        try: payload = part.get_content()
        except Exception: continue
        if isinstance(payload, str):
            if part.get_content_type() == "text/plain" and plain is None: plain = payload
            elif part.get_content_type() == "text/html" and html is None: html = payload
    if plain: return plain
    if html:
        p = _Text()
        try: p.feed(html)
        except Exception: pass
        return "\n".join(p.parts)
    return ""

def hdr(msg, name):
    v = msg.get(name, "")
    return " ".join(str(v).split())

def folder_label(profile, path):
    return str(path.relative_to(profile / "ImapMail")) if "ImapMail" in path.parts else str(path.relative_to(profile))

def cmd_list(profile):
    for p in mbox_files(profile):
        # cheap count: From_ separator lines
        n = sum(1 for line in p.read_bytes().splitlines() if line.startswith(b"From "))
        print(f"{n:6d}  {p.stat().st_size//1024:7d} KiB  {folder_label(profile, p)}")

def cmd_search(profile, query, folder_substr, limit, full_body, after):
    terms = query.lower().split()
    hits = 0
    for p in mbox_files(profile):
        label = folder_label(profile, p)
        if folder_substr and folder_substr.lower() not in label.lower(): continue
        for idx, msg, _raw in iter_messages(p):
            if after is not None:
                try:
                    sent = parsedate_to_datetime(hdr(msg, "Date"))
                except (TypeError, ValueError):
                    continue
                if sent is None:
                    continue
                if sent.tzinfo is None:
                    sent = sent.replace(tzinfo=timezone.utc)
                if sent < after:
                    continue
            head = " ".join(hdr(msg, k) for k in ("From", "To", "Subject", "Date"))
            hay = head.lower()
            body = ""
            if full_body:
                body = body_text(msg)
                hay += "\n" + body.lower()
            if terms and not all(t in hay for t in terms): continue
            snippet = (" ".join(body.split())[:160] if body else "")
            print(f"{label}#{idx}\t{hdr(msg,'Date')}\t{hdr(msg,'From')}\t{hdr(msg,'Subject')}" + (f"\t{snippet}" if snippet else ""))
            hits += 1
            if limit and hits >= limit: return
    print(f"# {hits} hit(s)", file=sys.stderr)

def cmd_show(profile, ref):
    # ref = <folder-label>#<index>
    label, _, idxs = ref.rpartition("#")
    idx = int(idxs)
    for p in mbox_files(profile):
        if folder_label(profile, p) != label: continue
        for i, msg, _raw in iter_messages(p):
            if i != idx: continue
            for k in ("From", "To", "Subject", "Date", "Cc", "Message-ID"):
                if msg.get(k): print(f"{k}: {hdr(msg,k)}")
            atts = [part.get_filename() for part in msg.walk() if part.get_content_disposition() == "attachment"]
            if atts: print(f"Attachments: {', '.join(a for a in atts if a)}")
            print("\n--- body (untrusted sender text) ---\n")
            print(body_text(msg)[:12000])
            return
    print(f"not found: {ref}", file=sys.stderr); sys.exit(1)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", help="default: auto-discover (incl. Flatpak)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    s = sub.add_parser("search"); s.add_argument("query", nargs="?", default="")
    s.add_argument("--folder", default=""); s.add_argument("--limit", type=int, default=20)
    s.add_argument("--body", action="store_true", help="also search message bodies (slower)")
    s.add_argument("--after", type=parse_after, default=None, help="only messages on or after this ISO date/time, e.g. 2026-09 or 2026-09-15T12:00Z")
    sh = sub.add_parser("show"); sh.add_argument("ref")
    a = ap.parse_args()
    profiles = [Path(a.profile)] if a.profile else profile_dirs()
    if not profiles:
        print("No Thunderbird profile found (looked in ~/.thunderbird, Flatpak, Snap).", file=sys.stderr); sys.exit(1)
    profile = profiles[0]
    print(f"# profile: {profile}", file=sys.stderr)
    if a.cmd == "list": cmd_list(profile)
    elif a.cmd == "search": cmd_search(profile, a.query, a.folder, a.limit, a.body, a.after)
    else: cmd_show(profile, a.ref)

if __name__ == "__main__":
    main()
