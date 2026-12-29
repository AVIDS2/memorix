"""Pure CPU checks for the edge encoder. No camera, SDK or image packages."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"clients"/"edge_capture"))
from ordinal import frame_bits, window


class Ordinal(unittest.TestCase):
    def test_tile_order_and_mask(self):
        # Horizontal luminance decreases by 6, vertical increases by 2.
        frame = [[190-6*x+2*y for x in range(32)] for y in range(32)]
        bits=frame_bits(frame)
        self.assertEqual(bits,"aaaaaaaaaaffffff"*4+"aaaaaaaaffffffff"*12)
        self.assertEqual(window(bits,bits),"o2:"+bits+bits)

    def test_flat_and_incomplete_input(self):
        self.assertEqual(frame_bits([[127]*32]*32),"0"*256)
        with self.assertRaises(ValueError):
            frame_bits([[1]*31]*32)


if __name__=="__main__":
    unittest.main()
