#!/usr/bin/env python3
"""
Generate labeled visual contact sheets for Interaction V2 Validation (Steps 2 through 9).
Reads PNG screenshots from `.local/interaction-v2/screenshots/` and composes
high-resolution annotated comparison grids in `.local/interaction-v2/`.
"""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / ".local" / "interaction-v2"
SHOT_DIR = OUT_DIR / "screenshots"


def make_grid(title: str, items: list[tuple[str, str]], out_name: str, cols: int = 2) -> str:
    loaded: list[tuple[str, Image.Image]] = []
    for label, fname in items:
        p = SHOT_DIR / fname
        if p.exists():
            img = Image.open(p).convert("RGB")
            img = img.resize((680, 425), Image.Resampling.LANCZOS)
            loaded.append((label, img))

    if not loaded:
        return ""

    rows = (len(loaded) + cols - 1) // cols
    cell_w, cell_h = 680, 465
    header_h = 48
    canvas = Image.new("RGB", (cols * cell_w + 24, rows * cell_h + header_h + 16), (11, 15, 22))
    draw = ImageDraw.Draw(canvas)
    font = ImageFont.load_default()

    draw.text((16, 14), title, fill=(88, 166, 255), font=font)

    for idx, (label, img) in enumerate(loaded):
        r = idx // cols
        c = idx % cols
        x0 = 12 + c * cell_w
        y0 = header_h + r * cell_h
        draw.rectangle([x0, y0, x0 + 672, y0 + 32], fill=(22, 27, 34))
        draw.text((x0 + 10, y0 + 9), label, fill=(230, 237, 243), font=font)
        canvas.paste(img, (x0, y0 + 34))

    out_path = OUT_DIR / out_name
    canvas.save(out_path, quality=95)
    return str(out_path.relative_to(ROOT))


def main() -> None:
    s1 = make_grid(
        "Kimodo VRM Studio V2 — Steps 2, 3 & 4: Whole-Phalange Grasp, 3 Actions & Multi-Avatar (VRM1 vs Seed-san)",
        [
            ("Step 2: Smartphone Desk Grasp (15 Phalange Capsules + Anchors)", "step2_phone_grasp_desk_closeup.png"),
            ("Step 2: Smartphone Ear Hold (15 Phalange Capsules + Anchors)", "step2_phone_hold_ear_closeup.png"),
            ("Step 3: Action 1 — Call Ear (Power Wrap)", "step3_v2_phone_call_ear_f110.png"),
            ("Step 3: Action 2 — Text View / SMS (Lateral Side + Thumb)", "step3_v2_phone_text_view_f110.png"),
            ("Step 3: Action 3 — Film Camera (Lateral Pinch, 0 Lens Occlusion)", "step3_v2_phone_film_camera_f110.png"),
            ("Step 4: Avatar 2 — Seed-san (1.56m, 51 bones, no upperChest)", "step4_seed_san_phone_ear.png"),
        ],
        "contact_sheet_steps_2_3_4.png",
        cols=2,
    )

    s2 = make_grid(
        "Kimodo VRM Studio V2 — Steps 5, 6, 7, 8 & 9: XL Scale, Mug, Button/Bed, 2-Hand Gamepad, Sheet Handover & Custom JSON",
        [
            ("Step 5: Phablet XL 96x15x178mm (Level-1 Scale Adaptation)", "step5_v2_phone_xl_dimensions_closeup.png"),
            ("Step 5: Mug — Drink by Handle (Handle Hook)", "step5_v2_mug_drink_handle_closeup.png"),
            ("Step 5: Mug — Carry by Body (Cylindrical Wrap)", "step5_v2_mug_carry_body_closeup.png"),
            ("Step 6: Desk Button Press (Index Tip Depression)", "step6_desk_button_press_closeup.png"),
            ("Step 6: Bed Supine Support (0.0mm Deformed Mesh Penetration)", "step6_bed_supine_zero_mesh_penetration.png"),
            ("Step 7: Two-Hand Gamepad Co-Manipulation (Bimanual + Thumb Sticks)", "step7_gamepad_two_hands_closeup.png"),
            ("Step 8: Inter-Avatar Sheet Handover (Double Contact @f92)", "step8_sheet_handover_double_contact_f92.png"),
            ("Step 9: Custom Tablet Imported via JSON + Level-2 Auto Grasp", "step9_custom_object_imported_json_closeup.png"),
        ],
        "contact_sheet_steps_5_to_9.png",
        cols=2,
    )
    print(f"Generated contact sheets: {s1}, {s2}")


if __name__ == "__main__":
    main()
