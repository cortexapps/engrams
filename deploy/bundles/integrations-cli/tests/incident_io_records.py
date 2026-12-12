"""Synthetic REST records related to incident I1 in the incident.io test server."""

from __future__ import annotations

from datetime import datetime

Query = dict[str, list[str]]
START = "2026-01-01T00:00:00Z"
END = "2026-01-02T00:00:00Z"
TIMESTAMPS = {"created_at": START, "updated_at": START}


def timestamp(value: str) -> datetime:
    if not isinstance(value, str):
        raise TypeError("Expected a timestamp")
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("Missing time zone")
    return result


def _value(query: Query, key: str, default: str = "") -> str:
    return query.get(key, [default])[0]


def _filter(query: Query, key: str, value: str) -> bool:
    return key not in query or value in query[key]


def invalid(field: str) -> tuple[int, dict]:
    return 422, {
        "type": "validation_error",
        "status": 422,
        "request_id": "request-fixture",
        "errors": [{"code": "invalid_value", "message": f"Invalid or missing {field}"}],
    }


def page(
    envelope: str,
    rows: list[dict],
    query: Query,
    maximum: int,
    *,
    include_total: bool = False,
) -> tuple[int, dict]:
    try:
        size = int(_value(query, "page_size", "25"))
    except ValueError:
        return invalid("page_size")
    if size < 1 or size > maximum:
        return invalid("page_size")
    after = _value(query, "after")
    ids = [row["id"] for row in rows]
    if after and after not in ids:
        return invalid("after")
    first = ids.index(after) + 1 if after else 0
    items = rows[first:first + size]
    metadata = {"page_size": size}
    if first + size < len(rows):
        metadata["after"] = items[-1]["id"]
    if include_total:
        metadata["total_record_count"] = len(rows)
    return 200, {envelope: items, "pagination_meta": metadata}


class Records:
    def __init__(self) -> None:
        self.statuses = [
            {"id": id_, "name": name, "category": category, "rank": rank,
             "description": "", **TIMESTAMPS}
            for rank, (id_, name, category) in enumerate([
                ("ST1", "Active", "live"), ("ST2", "Triage", "triage"), ("ST3", "Closed", "closed"),
            ])
        ]
        self.severities = [
            {"id": "SV1", "name": "Minor", "rank": 1, "description": "Limited impact", **TIMESTAMPS},
        ]
        self.users = [
            {"id": id_, "name": name, "role": "responder", "is_active": True,
             "base_role": {"id": "R1", "name": "Responder", "slug": "responder", "type": "base"},
             "custom_roles": [], "seats": {"on_call": "full_access", "response": "full_access"}}
            for id_, name in [("U1", "Responder One"), ("U2", "Responder Two")]
        ]
        self.schedules = [
            {"id": "S1", "name": "Primary rotation", "timezone": "UTC", "team_ids": [],
             "permalink": "https://incident.example.invalid/schedules/S1",
             "annotations": {}, **TIMESTAMPS},
        ]
        self.alerts = [
            {"id": "IA1",
             "incident": {
                 "id": "I1", "external_id": 1, "reference": "INC-1", "name": "Service outage",
                 "status_category": "active", "visibility": "public",
             },
             "alert": {
                 "id": "A1", "title": "Error rate increased", "status": "firing",
                 "alert_source_id": "AS1", "deduplication_key": "service-error", **TIMESTAMPS,
             }},
        ]
        self.escalations = [
            {"id": "E1", "title": "Service outage", "description": "Primary pager notification",
             "escalation_path_id": "EP1", "status": "triggered", "urgency": {"id": "EU1", "name": "High"},
             "creator": {"user": self._user("U1")}, "events": [],
             "related_incidents": [self.alerts[0]["incident"]],
             "related_alerts": [self.alerts[0]["alert"]],
             **TIMESTAMPS},
        ]

        def level(interruption: str) -> dict:
            return {"id": f"EP1-{interruption}", "type": "level", "level": {
                "ack_mode": "all", "time_to_ack_seconds": 300, "targets": [
                    {"id": "S1", "type": "schedule", "schedule_mode": "currently_on_call",
                     "interruption_level": interruption},
                ],
            }}

        # Only the v3 API lists paths that branch on urgency.
        self.escalation_paths = [
            {"id": "EP1", "name": "Primary escalation", "kind": "standalone", "team_ids": [],
             "current_responders": [{"id": "U2", "name": self._user("U2")["name"]}],
             "path": [{"id": "EP1-condition", "type": "if_else", "if_else": {
                 "conditions": [{
                     "subject": {"label": "Urgency", "reference": "escalation.urgency"},
                     "operation": {"label": "is one of", "value": "one_of"},
                     "param_bindings": [{"array_value": [{"literal": "EU1"}]}],
                 }],
                 "then_path": [level("high")], "else_path": [level("low")],
             }}]},
        ]
        self.catalog_types = [
            {"id": "CT1", "name": "Service", "description": "Service ownership",
             "type_name": 'Custom["Service"]', "engine_resource_type": 'CatalogEntry["Service"]',
             "ranked": False, "icon": "server", "categories": ["service"], "color": "blue",
             "is_editable": True, "supports_custom_aliases": True, "annotations": {},
             "use_name_as_identifier": True, **TIMESTAMPS,
             "schema": {"version": 1, "attributes": [
                 {"id": "CA1", "name": "Owner", "type": "User", "array": False, "mode": "dashboard"},
             ]}},
        ]
        self.catalog_entries = [
            {"id": "CE1", "catalog_type_id": "CT1", "name": "Example service",
             "external_id": "example-service", "rank": 0, "aliases": ["example"], "custom_aliases": [],
             "attribute_values": {"CA1": {"value": {"literal": "U2", "label": "Responder Two"}}},
             **TIMESTAMPS},
        ]
        self.timeline = [
            {"id": "T1", "incident_id": "I1", "timestamp": START, "title": "Error rate increased",
             "creator": {"user": self._user("U1")}, **TIMESTAMPS},
        ]
        self.follow_ups = [
            {"id": "F1", "incident_id": "I1", "creator": {"user": self._user("U1")},
             "title": "Review alert thresholds", "status": "outstanding", "labels": [],
             **TIMESTAMPS},
        ]
        self.postmortems = [
            {"id": "P1", "incident_id": "I1", "title": "Service outage review",
             "status": "completed", "type": "in_app", "editors": [self._user("U2")],
             "document_url": "https://incident.example.invalid/postmortems/P1",
             "exported_urls": [], **TIMESTAMPS},
        ]
        # The singular name is absent when there is no detail route. A
        # maximum page size of zero marks a list without pagination.
        self.routes = {
            "/v1/incident_statuses": ("incident_statuses", "incident_status", self.statuses, 0),
            "/v1/severities": ("severities", "severity", self.severities, 0),
            "/v2/schedules": ("schedules", "schedule", self.schedules, 10000),
            "/v3/escalations": ("escalations", "escalation", self.escalations, 50),
            "/v3/escalation_paths": ("escalation_paths", "escalation_path", self.escalation_paths, 25),
            "/v2/users": ("users", "user", self.users, 10000),
            "/v3/catalog_types": ("catalog_types", "catalog_type", self.catalog_types, 0),
            "/v2/incident_alerts": ("incident_alerts", None, self.alerts, 50),
            "/v2/incident_timeline_items": ("incident_timeline_items", None, self.timeline, 250),
            "/v3/follow_ups": ("follow_ups", "follow_up", self.follow_ups, 250),
            "/v1/postmortem_documents": ("postmortem_documents", "postmortem_document", self.postmortems, 250),
        }

    def _user(self, id_: str) -> dict:
        user = next(row for row in self.users if row["id"] == id_)
        return {key: user[key] for key in ("id", "name", "role")}

    def _schedule_entries(self, query: Query) -> tuple[int, dict] | None:
        from urllib.parse import urlencode

        schedule_id = _value(query, "schedule_id")
        if not schedule_id:
            return invalid("schedule_id")
        if schedule_id != "S1":
            return None

        cursor = "next+page/2="
        boundary = timestamp(END)
        start_value = _value(query, "entry_window_start", START)
        end_value = _value(query, "entry_window_end", END)
        try:
            start = boundary if start_value == cursor else timestamp(start_value)
        except ValueError:
            return invalid("entry_window_start")
        try:
            end = timestamp(end_value)
        except ValueError:
            return invalid("entry_window_end")
        if start >= end:
            return invalid("entry_window_end")

        entries: dict[str, list[dict]] = {"scheduled": [], "overrides": [], "final": []}
        payload: dict = {"schedule_entries": entries}
        if start < boundary and end > timestamp(START):
            scheduled = [{"start_at": START, "end_at": END, "entry_id": "SE1", "user": self._user("U1")}]
            overrides = [{"start_at": START, "end_at": END, "entry_id": "SE2", "user": self._user("U2")}]
            entries.update(scheduled=scheduled, overrides=overrides, final=overrides)
            if end > boundary:
                params = urlencode({
                    "schedule_id": schedule_id, "entry_window_start": cursor, "entry_window_end": end_value,
                })
                payload["pagination_meta"] = {
                    "after": cursor,
                    "after_url": f"https://api.incident.io/v2/schedule_entries?{params}",
                }
        else:
            second_end = "2026-01-03T00:00:00Z"
            if start < timestamp(second_end) and end > boundary:
                scheduled = [{"start_at": END, "end_at": second_end, "user": self._user("U1")}]
                entries.update(scheduled=scheduled, final=scheduled)
        return 200, payload

    def _catalog(self, path: str, query: Query) -> tuple[int, dict] | None:
        catalog_type = self.catalog_types[0]
        entries = self.catalog_entries
        if path == "/v3/catalog_entries":
            if not _value(query, "catalog_type_id"):
                return invalid("catalog_type_id")
            if not _value(query, "page_size"):
                return invalid("page_size")
            if _value(query, "catalog_type_id") != catalog_type["id"]:
                return None
            identifier = _value(query, "identifier")
            entries = [
                entry for entry in entries
                if not identifier or identifier in (
                    entry["id"], entry["name"], entry["external_id"], *entry["aliases"]
                )
            ]
            status, payload = page("catalog_entries", entries, query, 250, include_total=True)
            return status, {**payload, "catalog_type": catalog_type} if status == 200 else payload

        for entry in entries:
            if path == f"/v3/catalog_entries/{entry['id']}":
                return 200, {"catalog_entry": entry, "catalog_type": catalog_type}
        return None

    def get(self, path: str, query: Query) -> tuple[int, dict] | None:
        if path == "/v2/schedule_entries":
            return self._schedule_entries(query)
        if path == "/v3/catalog_entries" or path.startswith("/v3/catalog_entries/"):
            return self._catalog(path, query)
        if path == "/v1/postmortem_documents/P1/content":
            if not _filter(query, "incident_id", "I1"):
                return None
            return 200, {"markdown": "# Service outage review\n\nThe response team restored service.\n"}

        if path in self.routes:
            plural, _, rows, maximum = self.routes[path]
            if path == "/v2/incident_alerts":
                if not _value(query, "page_size"):
                    return invalid("page_size")
                rows = [
                    row for row in rows
                    if _filter(query, "incident_id", row["incident"]["id"])
                    and _filter(query, "alert_id", row["alert"]["id"])
                ]
            if path == "/v2/incident_timeline_items" and not _value(query, "incident_id"):
                return invalid("incident_id")
            if path == "/v3/follow_ups" and not _filter(query, "incident_mode", "standard"):
                rows = []
            if path == "/v3/escalations":
                rows = [
                    row for row in rows
                    if _filter(query, "status[one_of]", row["status"])
                    and row["status"] not in query.get("status[not_in]", [])
                    and _filter(query, "urgency[one_of]", row["urgency"]["id"])
                    and row["urgency"]["id"] not in query.get("urgency[not_in]", [])
                    and _filter(query, "incident[one_of]", row["related_incidents"][0]["id"])
                    and row["related_incidents"][0]["id"] not in query.get("incident[not_in]", [])
                ]
            rows = [row for row in rows if "incident_id" not in row or _filter(query, "incident_id", row["incident_id"])]
            if not maximum:
                return 200, {plural: rows}
            return page(plural, rows, query, maximum, include_total=path == "/v2/schedules")

        parent, _, id_ = path.rpartition("/")
        if parent in self.routes:
            _, singular, rows, _ = self.routes[parent]
            if singular is not None:
                for row in rows:
                    if row["id"] == id_ and ("incident_id" not in row or _filter(query, "incident_id", row["incident_id"])):
                        return 200, {singular: row}
        return None
