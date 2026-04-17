# Sonoma County land cover classification — methodology

This companion doc walks through the `sonoma_landcover.js` workflow step by step, explains the design choices, and describes what the outputs mean.

## 1. Region and why Sonoma

The region of interest is Sonoma County, California, pulled from the `TIGER/2018/Counties` feature collection using NAME `Sonoma` and state FIPS `06`. Sonoma is a useful test bed because every target class is actually present in meaningful amounts — redwood and oak forest on the coast and in the Mayacamas, vineyards and row crops in the valleys, urban cover in Santa Rosa and Petaluma, Lake Sonoma and the Russian River estuary, chaparral and grassland on rangeland, and post-fire bare ground from the Tubbs, Kincade, and Glass fires. That class diversity is what makes the confusion matrix interesting rather than lopsided.

## 2. Sentinel-2 imagery and cloud filtering

The workflow uses the `COPERNICUS/S2_SR_HARMONIZED` collection — surface-reflectance L2A, harmonized so the pre-2022 offset change is already corrected. Two seasonal windows are composited: Jun 1 – Sep 30, 2019 and Jun 1 – Sep 30, 2024. Summer was chosen because California's Mediterranean climate gives an almost cloud-free dry season, which makes cloud masking cheap and the composite sharp. It also produces the strongest spectral separation between green irrigated crops/vineyards and the surrounding cured-gold grassland, which helps the classifier draw that boundary cleanly.

Clouds are removed per scene using the Scene Classification Layer, dropping SCL classes 3 (cloud shadow), 8 and 9 (medium and high probability cloud), 10 (cirrus), and 11 (snow/ice). The scene-level `CLOUDY_PIXEL_PERCENTAGE < 40` filter drops pathological scenes before the SCL mask ever runs. Reflectance is divided by 10,000 to restore physical 0–1 units, and a per-pixel median reducer produces the composite — median rather than mean because it is robust to residual cloud edges that slip past SCL.

## 3. Spectral features

On top of the six native bands used directly (B2 blue, B3 green, B4 red, B8 NIR, B11 SWIR1, B12 SWIR2) the workflow adds four index bands. NDVI `(B8 − B4)/(B8 + B4)` separates photosynthetically active vegetation from everything else and is the dominant signal separating forest, irrigated cropland, and cured grassland. NDWI `(B3 − B8)/(B3 + B8)` (McFeeters) is a water detector that is much more reliable than raw blue reflectance in turbid estuarine water. NDBI `(B11 − B8)/(B11 + B8)` lights up impervious surfaces using the SWIR/NIR contrast that concrete and asphalt exhibit. BSI, the bare soil index, uses SWIR + red versus NIR + blue to flag exposed soil and burn scars. Ten features in total go into the classifier.

## 4. Reference labels — Dynamic World remapped to six classes

Google and WRI's Dynamic World V1 (`GOOGLE/DYNAMICWORLD/V1`) is used as the label source. It is a near-real-time 10 m land cover product derived from Sentinel-2 with a deep-learning backbone, and it ships both per-class probability bands and a single `label` band. The workflow takes the per-pixel *mode* of the `label` band across the same summer window, which smooths away transient misclassifications on a single date.

Dynamic World's nine classes are remapped to the six-class target schema:

| Target class | ID | Dynamic World source |
|---|---|---|
| forest    | 1 | 1 trees |
| grassland | 2 | 2 grass, 5 shrub_and_scrub |
| cropland  | 3 | 4 crops |
| water     | 4 | 0 water, 3 flooded_vegetation |
| built     | 5 | 6 built |
| barren    | 6 | 7 bare |

Dynamic World class 8 (snow / ice) is dropped because it is effectively absent in Sonoma in summer. Collapsing shrub/scrub into grassland is a deliberate simplification — chaparral and annual grassland are spectrally very similar in July, and keeping them separate tends to create a noisy boundary that inflates confusion without adding information. If vineyards specifically matter, the right move is to add a seventh class and hand-sample it rather than trying to coax the classifier to carve it out of DW's `crops` bucket.

## 5. Sampling and training split

Training points are drawn with `stratifiedSample`: 500 pixels per class at 20 m resolution (so ~3,000 total across the six classes). Stratification is important — without it, the rarer classes (water, barren) would be massively under-represented and the model would optimize for forest vs grassland at their expense. Samples are then split 70/30 into train and test using a seeded `randomColumn`, so accuracy is measured against pixels the classifier never saw.

## 6. Classifier — Random Forest

The model is `ee.Classifier.smileRandomForest` with 100 trees and `seed: 42` for reproducibility. Random Forest is the right default here for a handful of reasons: it handles the mixed-scale spectral + index features without normalization, it is resistant to the label noise that any auto-derived reference product like Dynamic World will have, it runs entirely inside Earth Engine with no data egress, and it produces a usable feature-importance breakdown that is printed as a chart at the end of the run.

The trained classifier is applied to *both* the 2019 and 2024 composites — the same model, same decision rules — so that any apparent change in the output map reflects actual changes in surface reflectance rather than differences in how the two years were classified.

## 7. Accuracy assessment

The held-out test split is classified and an error matrix is built with `errorMatrix('class', 'classification')`. Four metrics are printed: the confusion matrix itself, overall accuracy, Cohen's kappa, producer's accuracy per class (recall — of all true forest pixels, how many did we call forest?), and consumer's / user's accuracy per class (precision — of all pixels we called forest, how many really were forest?). For a six-class S2 + DW RF in a well-labeled region, overall accuracy in the 0.85–0.92 range and kappa in the 0.82–0.90 range are typical. Expect built and forest to be the strongest classes, and expect barren vs grassland and cropland vs grassland to be the weakest pairs — both are genuine spectral confusions and not a bug in the pipeline.

The feature-importance chart typically has NDVI and NDWI at the top, followed by B8 and B11; NDBI's contribution is usually modest because the built class is already well served by the SWIR bands themselves.

## 8. Change analysis — 2019 vs 2024

Three change products are produced. The first is a per-class area table in square kilometers for each year, computed by summing `ee.Image.pixelArea()` grouped by class at 30 m — that gives the class-proportion shift directly. The second is a pixel-level transition map coded as `10 * class_2019 + class_2024`, so for example a pixel that was forest in 2019 and grassland in 2024 takes the value 12. The third is three highlight layers — forest loss, forest gain, and built gain — that are the most interpretable for Sonoma given the 2019–2024 window.

In this specific window the dominant signal is post-fire recovery from the 2019 Kincade fire and the 2020 Glass fire. Both burned substantial forest in the Mayacamas and around Sonoma / Napa, and 2019 vs 2024 summer composites catch the transition to regenerating shrub/grass cover; expect the forest-loss highlight layer to cluster geographically on those burn scars. Modest built-up gain should show up around the edges of Santa Rosa, Windsor, and Rohnert Park.

## 9. Known limitations and what to tighten if it matters

Labels are not ground truth. Dynamic World is itself a model and inherits real errors, particularly in cropland / grassland boundaries and in recently-burned forest (which it may call shrub or bare). Treat the accuracy numbers as an agreement-with-DW metric; they are an upper bound on actual agreement with what a human labeler with aerial imagery would produce. To get a proper accuracy number, replace or augment the Dynamic World labels with a small hand-labeled set drawn from NAIP or high-resolution basemap imagery.

The other common tightening moves: add a winter composite (Dec–Feb) as extra bands to catch phenology — vineyards and deciduous oaks look very different in winter; add a DEM slope band from SRTM or USGS NED if cropland vs grassland separation matters; switch to a per-class probability output using `.setOutputMode('PROBABILITY')` and threshold at a value above 0.5 if you want a "confident" mask rather than a hard classification.

## 10. Running the code

Open `sonoma_landcover.js` in the Earth Engine Code Editor at https://code.earthengine.google.com, paste the whole file, and hit Run. The classified 2019 and 2024 maps turn on by default; the DW reference, RGB composites, and transition map are included but toggled off in the layer panel so they do not clutter the first view. The Inspector panel will print the confusion matrix, all four accuracy metrics, per-class area in km², and the feature-importance chart. Two `Export.image.toDrive` blocks are included at the bottom, commented out — uncomment them to push the two classified maps to your Google Drive as GeoTIFFs.
