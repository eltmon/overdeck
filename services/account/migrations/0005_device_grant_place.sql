-- PAN-5701 (F-11): where a device-code request came from, from Cloudflare's request.cf (city, region, country), shown on the Authorize step.
-- Never the IP address. No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
ALTER TABLE device_grants ADD COLUMN request_place TEXT;
