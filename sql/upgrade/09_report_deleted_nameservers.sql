# Copyright 2026 The Network People, Inc.
#
# Lists zones assigned to a deleted or missing nameserver. Until an admin
# assigns live ones, the API refuses to restore such a zone, or to save its
# nameservers unchanged.
#
# Read-only:
#
#   mysql nictool < 09_report_deleted_nameservers.sql

SELECT z.nt_zone_id, z.zone, z.deleted AS zone_deleted, zn.nt_nameserver_id,
       IF(n.nt_nameserver_id IS NULL, 'missing', 'deleted') AS nameserver
  FROM nt_zone_nameserver zn
  JOIN nt_zone z ON z.nt_zone_id = zn.nt_zone_id
  LEFT JOIN nt_nameserver n ON n.nt_nameserver_id = zn.nt_nameserver_id
 WHERE n.nt_nameserver_id IS NULL OR n.deleted = 1
 ORDER BY z.deleted, z.zone, zn.nt_nameserver_id;
