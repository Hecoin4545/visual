"""Validate transient camera frames and assess whether the image is usable."""

from io import BytesIO

import cv2
import numpy as np
from PIL import Image, UnidentifiedImageError


MAX_JPEG_BYTES = 700_000


def prepare_frame(raw: bytes) -> tuple[bytes, str]:
    """Remove metadata and cap dimensions before forwarding a JPEG to Gemini."""
    if not 0 < len(raw) <= MAX_JPEG_BYTES:
        raise ValueError("Camera frame exceeds the size limit.")
    try:
        with Image.open(BytesIO(raw), formats=["JPEG"]) as image:
            if image.width * image.height > 4_000_000 or min(image.size) < 16:
                raise ValueError("Unsupported camera frame dimensions.")
            image.thumbnail((1280, 1280))
            rgb = image.convert("RGB")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("The browser sent an unreadable camera frame.") from exc

    analysis = rgb.copy()
    analysis.thumbnail((320, 320))
    gray = cv2.cvtColor(np.asarray(analysis), cv2.COLOR_RGB2GRAY)
    if gray.mean() < 18:
        quality = "dark"
    elif cv2.Laplacian(gray, cv2.CV_32F).var() < 12:
        quality = "low detail"
    else:
        quality = "normal"
    # Saving without metadata also strips camera EXIF from uploaded frames.
    output = BytesIO()
    rgb.save(output, format="JPEG", quality=86)
    return output.getvalue(), quality
