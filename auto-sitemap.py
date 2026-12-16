"""Generate sitemap.xml from the canonical URLs of the site's HTML pages.

The <lastmod> of a page is only bumped to today when its HTML file has
actually changed (modified or untracked in the git working tree) or when
the page is new. Pages that have not changed keep the <lastmod> recorded
in the existing sitemap.xml, so re-running this script does not make
every page look freshly updated.
"""

import datetime
import pathlib
import subprocess
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urlsplit


DOMAIN = "https://focusmixer.com"
SITEMAP_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9"
XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml"

ET.register_namespace("", SITEMAP_NAMESPACE)
ET.register_namespace("xhtml", XHTML_NAMESPACE)


class PageMetadataParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.canonical = None
        self.alternates = {}

    def handle_starttag(self, tag, attrs):
        if tag.lower() != "link":
            return
        attributes = dict(attrs)
        relations = (attributes.get("rel") or "").lower().split()
        href = attributes.get("href")
        if not href:
            return
        if "canonical" in relations:
            self.canonical = href
        elif "alternate" in relations and attributes.get("hreflang"):
            self.alternates[attributes["hreflang"]] = href


def find_pages(home):
    pages = []
    site_origin = urlsplit(DOMAIN)
    for file_path in sorted(home.rglob("*.html")):
        if file_path.name == "article_template.html":
            continue
        parser = PageMetadataParser()
        parser.feed(file_path.read_text(encoding="utf-8"))
        if not parser.canonical:
            continue

        canonical = urlsplit(parser.canonical)
        if (
            canonical.scheme != site_origin.scheme
            or canonical.netloc != site_origin.netloc
            or canonical.query
            or canonical.fragment
        ):
            continue

        path = canonical.path
        if path in {"/", "/jp/"}:
            priority, changefreq = "1.0", "weekly"
        elif path.rstrip("/") in {"/privacy-policy", "/jp/privacy-policy"}:
            priority, changefreq = "0.5", "yearly"
        elif path in {"/blog/", "/news/"}:
            priority, changefreq = "0.6", "weekly"
        elif path.startswith(("/blog/", "/news/")):
            priority, changefreq = "0.7", "weekly"
        else:
            priority, changefreq = "0.5", "monthly"
        pages.append(
            (parser.canonical, priority, changefreq, parser.alternates, file_path)
        )

    return pages


def read_previous_lastmods(sitemap_path):
    """Return {url: lastmod} from the existing sitemap, or {} if absent."""
    if not sitemap_path.exists():
        return {}
    try:
        root = ET.parse(sitemap_path).getroot()
    except ET.ParseError:
        return {}
    lastmods = {}
    for url_element in root.findall(f"{{{SITEMAP_NAMESPACE}}}url"):
        loc = url_element.findtext(f"{{{SITEMAP_NAMESPACE}}}loc")
        lastmod = url_element.findtext(f"{{{SITEMAP_NAMESPACE}}}lastmod")
        if loc and lastmod:
            lastmods[loc.strip()] = lastmod.strip()
    return lastmods


def git_changed_files(home):
    """Return repo-relative paths changed in the working tree.

    Covers modified, staged, renamed and untracked files. Returns an
    empty set when git is unavailable or home is not a git repository.
    """
    try:
        result = subprocess.run(
            ["git", "-C", str(home), "status", "--porcelain", "-z",
             "--untracked-files=all"],
            capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return set()
    if result.returncode != 0:
        return set()

    changed = set()
    entries = result.stdout.split("\0")
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if len(entry) < 4:
            continue
        status, path = entry[:2], entry[3:]
        # Renames/copies carry the original path as the next NUL field.
        if "R" in status or "C" in status:
            index += 1
        changed.add(path)
    return changed


def git_last_commit_date(home, file_path):
    """Return the date (YYYY-MM-DD) of the last commit touching a file."""
    try:
        result = subprocess.run(
            ["git", "-C", str(home), "log", "-1", "--format=%cs", "--",
             str(file_path.relative_to(home))],
            capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None
    date = result.stdout.strip()
    return date or None


def generate_sitemap(home):
    today = datetime.date.today().isoformat()
    sitemap_path = home / "sitemap.xml"
    previous_lastmods = read_previous_lastmods(sitemap_path)
    changed_files = git_changed_files(home)
    pages = find_pages(home)

    urlset = ET.Element(f"{{{SITEMAP_NAMESPACE}}}urlset")
    for canonical, priority, changefreq, alternates, file_path in pages:
        relative_path = file_path.relative_to(home).as_posix()
        if relative_path in changed_files or canonical not in previous_lastmods:
            # Updated or newly added page. For a page that is only missing
            # from the previous sitemap but already committed unchanged,
            # prefer its last commit date over today.
            if relative_path in changed_files:
                lastmod = today
            else:
                lastmod = git_last_commit_date(home, file_path) or today
        else:
            lastmod = previous_lastmods[canonical]

        url_element = ET.SubElement(urlset, f"{{{SITEMAP_NAMESPACE}}}url")
        ET.SubElement(url_element, f"{{{SITEMAP_NAMESPACE}}}loc").text = canonical
        for language, href in sorted(alternates.items()):
            ET.SubElement(
                url_element,
                f"{{{XHTML_NAMESPACE}}}link",
                {"rel": "alternate", "hreflang": language, "href": href},
            )
        ET.SubElement(url_element, f"{{{SITEMAP_NAMESPACE}}}lastmod").text = lastmod
        ET.SubElement(url_element, f"{{{SITEMAP_NAMESPACE}}}changefreq").text = changefreq
        ET.SubElement(url_element, f"{{{SITEMAP_NAMESPACE}}}priority").text = priority

    ET.indent(urlset, space="  ")
    sitemap_content = ET.tostring(urlset, encoding="unicode", xml_declaration=True) + "\n"
    sitemap_path.write_text(sitemap_content, encoding="utf-8")
    return sitemap_path, len(pages)


if __name__ == "__main__":
    sitemap_path, page_count = generate_sitemap(pathlib.Path(__file__).resolve().parent)
    print(f"Generated {page_count} URLs in {sitemap_path}")
