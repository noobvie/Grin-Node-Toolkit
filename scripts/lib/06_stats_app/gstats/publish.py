"""changelog.json and notices.json: the two small public files besides
ecosystem.json. Both are rebuilt by every render (admin change or hourly run);
the pages work without either file."""

from . import changelog, jsonfile, notices


def write_extras(conn, www_data=None, shipped_dir=None, now=None):
    jsonfile.write_json("changelog.json",
                        changelog.build(conn, shipped_dir=shipped_dir, now=now), www_data)
    jsonfile.write_json("notices.json", notices.document(conn, now=now), www_data)
