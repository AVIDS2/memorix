"""Two-frame visual sketch. Input is a 32x32 luminance thumbnail."""


def frame_bits(pixels):
    if len(pixels) != 32 or any(len(row) != 32 for row in pixels):
        raise ValueError("Expected a 32x32 thumbnail")
    # Each tile contributes 32 comparisons and a 32-bit confidence mask.
    # Keep locality so a single obstruction cannot dominate the distance.
    tiles = []
    for top in range(0, 32, 8):
        for left in range(0, 32, 8):
            bits = mask = 0
            for row in range(top, top+8, 2):
                for col in range(left, left+8, 2):
                    h = int(pixels[row][max(0,col-2)]) - int(pixels[row][min(31,col+2)])
                    v = int(pixels[max(0,row-2)][col]) - int(pixels[min(31,row+2)][col])
                    for diff in (h, v):
                        bits = (bits << 1) | int(diff > 0)
                        mask = (mask << 1) | int(abs(diff) >= 5)
            tiles.append(f"{bits:08x}{mask:08x}")
    return "".join(tiles)


def window(first, last):
    return "o2:" + first + last
