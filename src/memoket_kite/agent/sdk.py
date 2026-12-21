"""Optional dependencies shared by setup preflight and the agent server."""


def load_sdk():
    """Resolve the complete SDK at point of use, including on an older installation."""

    class SDK:
        from mcp import MCPError
        from mcp.server import MCPServer
        from mcp.server.elicitation import render_elicitation_schema
        from mcp.server.mcpserver import Context
        from mcp.server.mcpserver.exceptions import ToolError
        from mcp.server.mcpserver.tools import Tool
        from mcp.shared.exceptions import NoBackChannelError
        from mcp.types import (
            ElicitRequest,
            ElicitRequestFormParams,
            ElicitResult,
            InputRequiredResult,
            ToolAnnotations,
        )
        from pydantic import BaseModel, ConfigDict, Field, ValidationError, create_model

        # isort: split
        import anyio

    return SDK
