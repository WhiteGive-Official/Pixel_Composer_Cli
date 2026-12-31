import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  RECIPE_LIMITS,
  RecipeValidationError,
  hexToRgb,
  parseRecipe,
} from "../src/recipe.ts";

const VALID_RECIPE = {
  effect: "shockwave",
  size: 64,
  frames: 12,
  fps: 16,
  seed: 42,
  palette: ["#5522cc", "#8855ff", "#66ddff", "#ffffff"],
};

test("parses default example recipe", () => {
  const examplePath = path.resolve("examples/shockwave.json");
  const raw: unknown = JSON.parse(fs.readFileSync(examplePath, "utf8"));
  const recipe = parseRecipe(raw);

  assert.equal(recipe.effect, "shockwave");
  assert.equal(recipe.size, 64);
  assert.equal(recipe.frames, 12);
  assert.equal(recipe.fps, 16);
  assert.equal(recipe.seed, 42);
  assert.deepEqual(recipe.palette, ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"]);
});

test("normalizes palette hex colors to uppercase and freezes result", () => {
  const recipe = parseRecipe(VALID_RECIPE);
  assert.deepEqual(recipe.palette, ["#5522CC", "#8855FF", "#66DDFF", "#FFFFFF"]);
  assert.equal(Object.isFrozen(recipe), true);
  assert.equal(Object.isFrozen(recipe.palette), true);
});

test("rejects non-object inputs", () => {
  for (const bad of [null, undefined, [], "shockwave", 123, true]) {
    assert.throws(() => parseRecipe(bad), RecipeValidationError);
  }
});

test("rejects missing required fields", () => {
  for (const key of Object.keys(VALID_RECIPE) as Array<keyof typeof VALID_RECIPE>) {
    const copy: Record<string, unknown> = { ...VALID_RECIPE };
    delete copy[key];
    assert.throws(
      () => parseRecipe(copy),
      (err) => {
        assert.ok(err instanceof RecipeValidationError);
        assert.match(err.message, new RegExp(`missing required field "${key}"`));
        return true;
      },
    );
  }
});

test("rejects unknown fields", () => {
  assert.throws(
    () => parseRecipe({ ...VALID_RECIPE, extra: true }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /unknown field "extra"/);
      return true;
    },
  );
});

test("rejects unsupported effect names", () => {
  assert.throws(
    () => parseRecipe({ ...VALID_RECIPE, effect: "fireball" }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /field "effect"/);
      return true;
    },
  );
});

test("enforces integer ranges on numeric fields", () => {
  const cases: Array<[keyof typeof VALID_RECIPE, unknown]> = [
    ["size", RECIPE_LIMITS.size.min - 1],
    ["size", RECIPE_LIMITS.size.max + 1],
    ["size", 64.5],
    ["size", "64"],
    ["frames", 0],
    ["frames", RECIPE_LIMITS.frames.max + 1],
    ["frames", 12.2],
    ["fps", 0],
    ["fps", RECIPE_LIMITS.fps.max + 1],
    ["seed", -1],
    ["seed", RECIPE_LIMITS.seed.max + 1],
    ["seed", 1.5],
    ["seed", Number.NaN],
    ["seed", Number.POSITIVE_INFINITY],
  ];

  for (const [field, value] of cases) {
    assert.throws(
      () => parseRecipe({ ...VALID_RECIPE, [field]: value }),
      (err) => {
        assert.ok(err instanceof RecipeValidationError);
        assert.match(err.message, new RegExp(`field "${field}"`));
        return true;
      },
      `Expected ${field}=${String(value)} to fail`,
    );
  }
});

test("enforces total pixel count limit", () => {
  assert.throws(
    () => parseRecipe({ ...VALID_RECIPE, size: 1024, frames: 9 }),
    (err) => {
      assert.ok(err instanceof RecipeValidationError);
      assert.match(err.message, /total pixel count/);
      return true;
    },
  );

  // Exactly at the limit should pass (1024 * 1024 * 8 = 8,388,608)
  const atLimit = parseRecipe({ ...VALID_RECIPE, size: 1024, frames: 8 });
  assert.equal(atLimit.size, 1024);
  assert.equal(atLimit.frames, 8);
});

test("rejects invalid palette formats", () => {
  const palette257 = Array.from({ length: 257 }, (_, i) => {
    const v = (i % 256).toString(16).padStart(2, "0").toUpperCase();
    return `#${v}${v}${v}`;
  });
  const sparse = new Array<string>(2);
  sparse[0] = "#5522CC";

  const invalidPalettes: unknown[] = [
    "#5522CC",
    [],
    ["#5522CC"],
    palette257,
    sparse,
    ["#52C", "#8855FF", "#66DDFF", "#FFFFFF"],
    ["5522CC", "#8855FF", "#66DDFF", "#FFFFFF"],
    ["#5522CCFF", "#8855FF", "#66DDFF", "#FFFFFF"],
    ["#GGGGGG", "#8855FF", "#66DDFF", "#FFFFFF"],
    [123, "#8855FF", "#66DDFF", "#FFFFFF"],
  ];

  for (const palette of invalidPalettes) {
    assert.throws(
      () => parseRecipe({ ...VALID_RECIPE, palette }),
      RecipeValidationError,
      `Expected palette ${JSON.stringify(palette)} to fail`,
    );
  }
});

test("hexToRgb converts valid colors and rejects invalid ones", () => {
  assert.deepEqual(hexToRgb("#5522CC"), [0x55, 0x22, 0xcc]);
  assert.deepEqual(hexToRgb("#FFFFFF"), [255, 255, 255]);
  assert.throws(() => hexToRgb("#FFF"), RangeError);
});
