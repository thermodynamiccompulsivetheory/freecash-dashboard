"""Mining pool dashboard integrations (MaxPool, Abel Nakamoto, etc.)."""

from .abel_nakamoto import AbelNakamotoService
from .base import MiningSnapshot
from .maxpool import MaxPoolService

__all__ = ["AbelNakamotoService", "MaxPoolService", "MiningSnapshot"]
