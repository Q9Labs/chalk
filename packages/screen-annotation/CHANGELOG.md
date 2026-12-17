# Changelog

## Unreleased

- `paintAnnotation` takes `namePens`: a pen's arrow then shows its person's first name while they hover or write, except the arrow of the person it is painted for. Finished marks still never show a name, and without it only a laser pointer is named, as on a screen share (#PR).

## 6.6.5

- `paintAnnotation` puts a name only beside a laser pointer, never on a mark or a pen, so marks stay clean while they stay on screen. `nameMarksExcept` is deprecated and ignored (#2090).

## 6.4.0

- The package declares Apache-2.0 and ships the Chalk NOTICE file. There are no API changes (#1808).

## 6.1.0

- Introduce shared frame mapping, stroke geometry, and Canvas rendering for screen annotation across web, mobile, and recording tools.
