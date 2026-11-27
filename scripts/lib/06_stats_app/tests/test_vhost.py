"""The stats vhost upgrade (gstats.vhost) and the nginx text the installer writes.

An existing box has a vhost that Setup Nginx generated once and certbot then
edited; the upgrade must move it onto the locations snippet without touching
anything else. The generator and the snippet are bash heredocs, so these tests
read them out of the shell files: the real text, not a copy.
"""

import os
import re
import unittest

from tests import common

from gstats import vhost

SCRIPTS = os.path.dirname(common.LIB_DIR)
GENERATOR = os.path.join(SCRIPTS, "06_global_grin_health.sh")
STADM_NGINX = os.path.join(common.LIB_DIR, "06_lib_stats_nginx.sh")
ROOT = "/var/www/grin-stats"

# A vhost as the generator wrote it before the locations snippet existed, after
# certbot turned its server block into the 443 one and added the redirect block.
OLD_VHOST = """server {
    server_name world.example.org;

    root  /var/www/grin-stats;
    index index.html;

    ssi on;

    gzip            on;

    location / {
        try_files $uri $uri/ =404;
    }

    location /assets/ {
        add_header Cache-Control "public, max-age=2592000";
        try_files $uri =404;
    }

    location /data/ {
        # Block direct URL access — only allow requests originating from this site
        valid_referers server_names;
        if ($invalid_referer) {
            return 403;
        }
        add_header Cache-Control "public, max-age=300";
        try_files $uri =404;
    }

    location = /api/summary      { include /etc/nginx/snippets/grin-api.conf; alias /var/www/grin-stats/data/summary.json;      }
    location = /api/peers        { return 404; }
    location /api/ { return 404; }

    # ── Community node submission ──────────────────────────────────────────────
    location = /submit-token {
        limit_req        zone=grin_submit burst=5 nodelay;
        proxy_pass         http://127.0.0.1:5060;
    }

    location = /add-node {
        limit_req        zone=grin_submit burst=3 nodelay;
        proxy_pass         http://127.0.0.1:5060;
        client_max_body_size 2k;
    }

    location = /support {
        limit_req        zone=grin_submit burst=3 nodelay;
        proxy_pass         http://127.0.0.1:5060;
        client_max_body_size 4k;
    }

    location = /report {
        limit_req        zone=grin_submit burst=3 nodelay;
        proxy_pass         http://127.0.0.1:5060;
        client_max_body_size 4k;
    }

    access_log /var/log/nginx/grin-stats-access.log;
    error_log  /var/log/nginx/grin-stats-error.log;

    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/world.example.org/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/world.example.org/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot

}
server {
    if ($host = world.example.org) {
        return 301 https://$host$request_uri;
    } # managed by Certbot


    listen 80;
    server_name world.example.org;
    return 404; # managed by Certbot


}
"""


def heredoc(path, opener, end):
    """Body of the heredoc that starts on the line containing `opener`."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    start = text.index("\n", text.index(opener)) + 1
    stop = text.index("\n" + end + "\n", start)
    return text[start:stop]


def generated_vhost():
    body = heredoc(GENERATOR, 'cat > "$NGINX_STATS_CONF" <<NGINX', "NGINX")
    body = body.replace("\\$", "$")
    for var, value in (("${stats_domain}", "world.example.org"), ("${WWW_DIR}", ROOT),
                       ("${SUBMIT_SERVER_PORT}", "5060")):
        body = body.replace(var, value)
    assert "${" not in body, re.findall(r"\$\{\w+\}", body)
    return body


def locations(text):
    """(modifier, uri) of every location block at the top level of `text`."""
    found = []
    for start, brace, _end in vhost._blocks(text, 0, len(text)):
        m = vhost._LOCATION_RE.fullmatch(vhost._header(text, start, brace))
        if m:
            found.append(((m.group(1) or ""), m.group(2)))
    return found


class PatchTest(unittest.TestCase):

    def test_old_vhost_moves_onto_the_snippet(self):
        new, changed = vhost.patch(OLD_VHOST, ROOT)
        self.assertTrue(changed)
        self.assertEqual(new.count(vhost.LOCATIONS_INCLUDE), 1)
        for gone in ("location / {", "location = /support", "location = /report"):
            self.assertNotIn(gone, new)
        for kept in ("location /assets/", "location /data/", "if ($invalid_referer)",
                     "location = /submit-token", "location = /add-node", "location /api/ ",
                     "alias /var/www/grin-stats/data/summary.json", "listen 443 ssl;",
                     "ssl_certificate_key", "return 301 https://$host$request_uri;"):
            self.assertIn(kept, new)
        # Only the server block serving the web root changed; the redirect block is as it was.
        self.assertEqual(new[new.rindex("server {"):], OLD_VHOST[OLD_VHOST.rindex("server {"):])
        self.assertEqual(new.count("{"), new.count("}"))

    def test_a_second_run_changes_nothing(self):
        once, _ = vhost.patch(OLD_VHOST, ROOT)
        self.assertEqual(vhost.patch(once, ROOT), (once, False))

    def test_a_vhost_for_another_root_is_left_alone(self):
        other = OLD_VHOST.replace("root  /var/www/grin-stats;", "root /var/www/elsewhere;")
        self.assertEqual(vhost.patch(other, ROOT), (other, False))

    def test_the_generated_vhost_already_has_the_include_and_no_owned_location(self):
        text = generated_vhost()
        self.assertEqual(vhost.patch(text, ROOT), (text, False))
        server_body = text[text.index("{") + 1:text.rindex("}")]
        self.assertFalse(set(locations(server_body)) & vhost.OWNED)
        self.assertEqual(text.count(vhost.LOCATIONS_INCLUDE), 1)

    def test_unbalanced_files_are_refused(self):
        with self.assertRaises(vhost.VhostError):
            vhost.patch(OLD_VHOST + "server {\n", ROOT)

    def test_quotes_with_escapes_variables_and_fragments_parse(self):
        extra = ('    add_header X-Note "say \\"{hi}\\" # not a comment";\n'
                 "    set $v ${host}x;\n"
                 "    error_page 418 https://example.org/#frag;\n")
        text = OLD_VHOST.replace("    ssi on;\n", "    ssi on;\n" + extra, 1)
        new, changed = vhost.patch(text, ROOT)
        self.assertTrue(changed)
        self.assertIn(extra, new)
        self.assertNotIn("location / {", new)
        self.assertEqual(new.count(vhost.LOCATIONS_INCLUDE), 1)

    def test_a_commented_out_include_does_not_count(self):
        text = OLD_VHOST.replace("    ssi on;\n",
                                 "    ssi on;\n    # " + vhost.LOCATIONS_INCLUDE + "\n", 1)
        new, _ = vhost.patch(text, ROOT)
        live = re.findall(r"(?m)^[ \t]*include /etc/nginx/snippets/grin-stats-locations", new)
        self.assertEqual(len(live), 1)

    def test_a_hand_edited_root_location_is_reported(self):
        replaced = []
        vhost.patch(OLD_VHOST, ROOT, replaced)
        self.assertEqual(replaced, [])
        edited = OLD_VHOST.replace("        try_files $uri $uri/ =404;\n    }",
                                   '        auth_basic "x";\n        try_files $uri $uri/ =404;\n    }', 1)
        vhost.patch(edited, ROOT, replaced)
        self.assertEqual(replaced, ['auth_basic "x"; try_files $uri $uri/ =404;'])

    def test_crlf_vhost(self):
        new, changed = vhost.patch(OLD_VHOST.replace("\n", "\r\n"), ROOT)
        self.assertTrue(changed)
        self.assertNotIn("location / {", new)
        self.assertEqual(new.count(vhost.LOCATIONS_INCLUDE), 1)
        self.assertEqual(vhost.patch(new, ROOT)[1], False)

    def test_robots_txt_does_not_name_the_admin(self):
        # robots.txt is public: a Disallow line would name the path the
        # allow-list gate answers 404 for.
        body = heredoc(GENERATOR, 'cat > "$WWW_DIR/robots.txt" <<ROBOTS', "ROBOTS")
        self.assertNotIn("/admin", body)


class SnippetTest(unittest.TestCase):
    """The locations snippet written by stadm_nginx_write_snippets."""

    def setUp(self):
        # ${realip} is bash's: the real-IP include line, or empty.
        self.text = heredoc(STADM_NGINX, 'cat > "$STADM_SNIP_LOCATIONS" <<SNIP', "SNIP").replace(
            "${realip}", "include /etc/nginx/snippets/cloudflare-realip.conf;")
        self.admin = heredoc(STADM_NGINX, 'cat > "$STADM_SNIP_ADMIN" <<SNIP', "SNIP")

    def test_defines_exactly_the_locations_the_patch_removes(self):
        self.assertEqual(sorted(locations(self.text)), sorted(vhost.OWNED))

    def test_admin_hardening(self):
        t = self.text
        self.assertIn("location = /admin { return 404; }", t)
        self.assertIn("limit_req        zone=grin_admin_login burst=3 nodelay;", t)
        self.assertIn("limit_req        zone=grin_admin burst=30 nodelay;", t)
        self.assertIn("location @admin_404 { return 404; }", t)
        self.assertIn("include ${STADM_SNIP_CSP};", t)
        a = self.admin
        for line in ("proxy_set_header   X-Real-IP       \\$remote_addr;",
                     'proxy_set_header   X-Forwarded-For "";', "proxy_set_header   Host            \\$host;",
                     "ssi off;", "proxy_intercept_errors on;", "error_page 404 = @admin_404;"):
            self.assertIn(line, a)
        # The app's own X-Robots-Tag / Cache-Control / CSP pass through on every
        # status: an nginx add_header (2xx/3xx only) paired with proxy_hide_header
        # would strip them from the app's 4xx answers, and one sent `always` would
        # set the gate's 404 apart from any other 404.
        self.assertNotRegex(a, r"(?m)^\s*(add_header|proxy_hide_header)\b")

    def test_page_scripts_are_revalidated(self):
        block = self.text[self.text.index("location /js/ {"):]
        block = block[:block.index("\n}")]
        self.assertIn('add_header Cache-Control "no-cache";', block)
        self.assertIn("try_files \\$uri =404;", block)

    def test_message_routes_take_the_real_ip_only(self):
        for uri in ("/support", "/report"):
            block = self.text[self.text.index(f"location = {uri} {{"):]
            block = block[:block.index("\n}")]
            self.assertIn("X-Real-IP       \\$remote_addr;", block)
            self.assertIn('X-Forwarded-For "";', block)
            self.assertIn("client_max_body_size 4k;", block)


if __name__ == "__main__":
    unittest.main()
