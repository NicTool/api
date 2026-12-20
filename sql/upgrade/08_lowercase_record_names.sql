# Copyright 2004-2026 The Network People, Inc.
#
# Stores record names in lowercase, the form the API now writes. RFC 4343
# makes DNS names match case-insensitively, so this changes no answer. Run
# it after 07_lowercase_zone_names.sql.
#
# It lowercases the owner (name) and each rdata column that holds nothing but
# a domain name. RRSIG and SOA pack a name into address beside fields whose
# case matters, so they keep their spelling until the API next saves them.
#
# RFC 4343 folds only ASCII A-Z, and an escape (\X or \DDD) stands for the
# byte written. A value holding a backslash or a non-ASCII character is left
# for an admin to fix by hand, as MySQL's LOWER() honors neither rule.
#
# The SELECT at the end lists live records in one zone with the same name,
# type and rdata, once lowercased, for an admin to delete. The API refuses
# to create such a record, but doesn't remove what is already stored.
#
# Idempotent, so it is safe to re-run:
#
#   mysql nictool < 08_lowercase_record_names.sql

UPDATE nt_zone_record
   SET name = LOWER(name), timestamp = timestamp
 WHERE name <> LOWER(name)
   AND INSTR(name, CHAR(92)) = 0
   AND name NOT REGEXP '[^ -~]';

# CNAME 5, DNAME 39, HTTPS 65, MX 15, NS 2, NSEC 47, NXT 30, PTR 12, SRV 33,
# SVCB 64, and IPSECKEY 45 when its gateway type (priority) is 3, a name
UPDATE nt_zone_record
   SET address = LOWER(address), timestamp = timestamp
 WHERE (type_id IN (2, 5, 12, 15, 30, 33, 39, 47, 64, 65) OR (type_id = 45 AND priority = 3))
   AND address <> LOWER(address)
   AND INSTR(address, CHAR(92)) = 0
   AND address NOT REGEXP '[^ -~]';

# NAPTR 35 keeps its replacement in description
UPDATE nt_zone_record
   SET description = LOWER(description), timestamp = timestamp
 WHERE type_id = 35
   AND description <> LOWER(description)
   AND INSTR(description, CHAR(92)) = 0
   AND description NOT REGEXP '[^ -~]';

# description is rdata for IPSECKEY 45, NAPTR 35, NSEC 47 and NXT 30, and a
# comment for every other type
SELECT r.nt_zone_id, r.nt_zone_record_id, r.name AS `live record duplicating another`, r.type_id
  FROM nt_zone_record r
  JOIN (SELECT nt_zone_id, LOWER(name) AS name, type_id, address,
               weight, priority, other,
               IF(type_id IN (30, 35, 45, 47), description, NULL) AS rdata_description
          FROM nt_zone_record
         WHERE deleted = 0
         GROUP BY nt_zone_id, LOWER(name), type_id, address, weight, priority, other, rdata_description
        HAVING COUNT(*) > 1) d
    ON d.nt_zone_id = r.nt_zone_id
   AND d.name = LOWER(r.name)
   AND d.type_id = r.type_id
   AND d.address = r.address
   AND d.weight <=> r.weight
   AND d.priority <=> r.priority
   AND d.other <=> r.other
   AND d.rdata_description <=> IF(r.type_id IN (30, 35, 45, 47), r.description, NULL)
 WHERE r.deleted = 0
 ORDER BY r.nt_zone_id, LOWER(r.name), r.type_id, r.nt_zone_record_id;
