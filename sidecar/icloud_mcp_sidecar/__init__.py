"""iCloud sidecar: a JSON-RPC 2.0 server on stdio that embeds one pinned pyicloud version.

See ``src/vps/protocol.ts`` for the wire contract. Run it with ``python -m icloud_mcp_sidecar``.
"""

PROTOCOL_VERSION = 1
__version__ = "0.1.0"
