"""Flask blueprints package."""

from blueprints.analytics import analytics_bp
from blueprints.mining import mining_bp
from blueprints.automation import automation_bp

__all__ = ["analytics_bp", "mining_bp", "automation_bp"]
