/**
 * Sonoma County, CA — Land cover classification with Sentinel-2 + Dynamic World
 * ----------------------------------------------------------------------------
 * Paste this whole file into the Earth Engine Code Editor
 * (https://code.earthengine.google.com) and click Run.
 *
 * Workflow:
 *   1. Define ROI (Sonoma County, CA)
 *   2. Pull Sentinel-2 SR Harmonized, cloud-mask with SCL, build summer median
 *      composites for two windows (2019 and 2024)
 *   3. Derive spectral features: NDVI, NDWI, NDBI, BSI
 *   4. Pull Dynamic World V1 labels as reference classes and remap 9 DW
 *      classes into a 6-class schema (forest, grassland, cropland, water,
 *      built, barren)
 *   5. Stratified-sample the 2019 composite + DW labels, train a Random
 *      Forest (ee.Classifier.smileRandomForest)
 *   6. Apply the trained RF to both composites to produce classified maps
 *   7. Evaluate with confusion matrix, overall / producer's / consumer's
 *      accuracy, kappa, and feature importance
 *   8. Change analysis — class proportions, area in km^2, forest loss /
 *      gain highlight, transition map
 *
 * Reference classes (remapped from Dynamic World):
 *   1 forest     (DW 1  trees)
 *   2 grassland  (DW 2 grass + DW 5 shrub_and_scrub)
 *   3 cropland   (DW 4  crops)
 *   4 water      (DW 0 water + DW 3 flooded_vegetation)
 *   5 built      (DW 6  built)
 *   6 barren     (DW 7  bare)
 *   DW 8 (snow/ice) is ignored — effectively absent in Sonoma in summer.
 */

// ============================================================
// 1. Region of interest — Sonoma County, CA
// ============================================================
var counties = ee.FeatureCollection('TIGER/2018/Counties');
var sonoma = counties.filter(ee.Filter.and(
  ee.Filter.eq('NAME', 'Sonoma'),
  ee.Filter.eq('STATEFP', '06') // California FIPS
));
var roi = sonoma.geometry();
Map.centerObject(roi, 9);
Map.addLayer(roi, {color: 'yellow'}, 'Sonoma County (ROI)', false);


// ============================================================
// 2. Sentinel-2 helpers — cloud mask + spectral indices
// ============================================================

// Mask clouds, shadows, cirrus, and snow using the Scene Classification Layer.
// SCL legend (see COPERNICUS/S2_SR_HARMONIZED docs):
//   3 = cloud shadow, 8 = med-prob cloud, 9 = high-prob cloud,
//   10 = cirrus, 11 = snow / ice
function maskS2(image) {
  var scl = image.select('SCL');
  var mask = scl.neq(3)
              .and(scl.neq(8))
              .and(scl.neq(9))
              .and(scl.neq(10))
              .and(scl.neq(11));
  // Scale reflectance bands to 0-1; keep time metadata for compositing
  return image.updateMask(mask)
              .divide(10000)
              .copyProperties(image, ['system:time_start']);
}

// Add NDVI, NDWI, NDBI, BSI bands
function addIndices(img) {
  var ndvi = img.normalizedDifference(['B8', 'B4']).rename('NDVI');          // vegetation
  var ndwi = img.normalizedDifference(['B3', 'B8']).rename('NDWI');          // water (McFeeters)
  var ndbi = img.normalizedDifference(['B11', 'B8']).rename('NDBI');         // built-up
  var bsi  = img.expression(
    '((SWIR1 + RED) - (NIR + BLUE)) / ((SWIR1 + RED) + (NIR + BLUE))',
    {
      SWIR1: img.select('B11'),
      RED:   img.select('B4'),
      NIR:   img.select('B8'),
      BLUE:  img.select('B2')
    }
  ).rename('BSI'); // bare-soil
  return img.addBands([ndvi, ndwi, ndbi, bsi]);
}

// Build a summer median composite for one year-window
function buildComposite(startDate, endDate, label) {
  var col = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
    .filterBounds(roi)
    .filterDate(startDate, endDate)
    .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 40))
    .map(maskS2);
  print(label + ' S2 scenes used:', col.size());
  var comp = col.median().clip(roi);
  return addIndices(comp);
}


// ============================================================
// 3. Build two seasonal composites — Jun-Sep (dry summer)
// ============================================================
var comp2019 = buildComposite('2019-06-01', '2019-09-30', '2019 summer');
var comp2024 = buildComposite('2024-06-01', '2024-09-30', '2024 summer');

var visRGB = {bands: ['B4', 'B3', 'B2'], min: 0, max: 0.3};
Map.addLayer(comp2019, visRGB, '2019 summer RGB', false);
Map.addLayer(comp2024, visRGB, '2024 summer RGB', false);


// ============================================================
// 4. Dynamic World reference labels — remapped to 6 classes
// ============================================================
// Remap dictionary: DW class index -> target class index
//   DW 0 water               -> 4 water
//   DW 1 trees               -> 1 forest
//   DW 2 grass               -> 2 grassland
//   DW 3 flooded_vegetation  -> 4 water
//   DW 4 crops               -> 3 cropland
//   DW 5 shrub_and_scrub     -> 2 grassland
//   DW 6 built               -> 5 built
//   DW 7 bare                -> 6 barren
var DW_FROM = [0, 1, 2, 3, 4, 5, 6, 7];
var DW_TO   = [4, 1, 2, 4, 3, 2, 5, 6];

function getDWLabels(startDate, endDate) {
  var dw = ee.ImageCollection('GOOGLE/DYNAMICWORLD/V1')
    .filterBounds(roi)
    .filterDate(startDate, endDate);
  // Per-pixel modal class over the window — noise-resistant
  var label = dw.select('label').mode();
  return label.remap(DW_FROM, DW_TO).rename('class').clip(roi);
}

var ref2019 = getDWLabels('2019-06-01', '2019-09-30');
var ref2024 = getDWLabels('2024-06-01', '2024-09-30');

var CLASS_NAMES   = ['forest', 'grassland', 'cropland', 'water', 'built', 'barren'];
var CLASS_PALETTE = ['#228B22', '#ADFF2F',  '#FFD700',  '#1E90FF','#8B0000','#A9A9A9'];
var classVis = {min: 1, max: 6, palette: CLASS_PALETTE};

Map.addLayer(ref2019, classVis, 'DW reference 2019', false);
Map.addLayer(ref2024, classVis, 'DW reference 2024', false);


// ============================================================
// 5. Stratified sampling for training / test
// ============================================================
var FEATURES = ['B2', 'B3', 'B4', 'B8', 'B11', 'B12',
                'NDVI', 'NDWI', 'NDBI', 'BSI'];

// Train against 2019; the same trained model is then applied to 2024 too.
var trainingStack = comp2019.select(FEATURES).addBands(ref2019);

var samples = trainingStack.stratifiedSample({
  numPoints: 500,        // 500 per class -> ~3000 total
  classBand: 'class',
  region: roi,
  scale: 20,
  seed: 42,
  geometries: true
});

// 70 / 30 train-test split
samples = samples.randomColumn('r', 42);
var train = samples.filter(ee.Filter.lt('r',  0.7));
var test  = samples.filter(ee.Filter.gte('r', 0.7));
print('Training sample count:', train.size());
print('Test sample count:',     test.size());


// ============================================================
// 6. Random Forest classifier
// ============================================================
var rf = ee.Classifier.smileRandomForest({
            numberOfTrees: 100,
            seed: 42
         })
         .train({
            features: train,
            classProperty: 'class',
            inputProperties: FEATURES
         });


// ============================================================
// 7. Classify both composites
// ============================================================
var classified2019 = comp2019.select(FEATURES).classify(rf).rename('class');
var classified2024 = comp2024.select(FEATURES).classify(rf).rename('class');

Map.addLayer(classified2019, classVis, 'Classified 2019', true);
Map.addLayer(classified2024, classVis, 'Classified 2024', true);


// ============================================================
// 8. Accuracy — confusion matrix and per-class metrics
// ============================================================
var validated = test.classify(rf);
var cm = validated.errorMatrix('class', 'classification');

print('=== Accuracy on hold-out test ===');
print('Confusion matrix:',         cm);
print('Overall accuracy:',         cm.accuracy());
print('Kappa:',                    cm.kappa());
print("Producer's accuracy:",      cm.producersAccuracy()); // recall per class
print("Consumer's / user's accuracy:", cm.consumersAccuracy()); // precision per class

// Feature importance chart
var importance = ee.Dictionary(rf.explain().get('importance'));
var impChart = ui.Chart.array.values({
    array: importance.values(),
    axis:  0,
    xLabels: importance.keys()
  }).setChartType('ColumnChart')
    .setOptions({
      title:  'Random Forest feature importance',
      hAxis:  {title: 'Feature'},
      vAxis:  {title: 'Importance'},
      legend: {position: 'none'}
    });
print(impChart);


// ============================================================
// 9. Change analysis — class proportions and area in km^2
// ============================================================
function areaByClass(classImg, label) {
  var img = ee.Image.pixelArea().divide(1e6).addBands(classImg);
  var result = img.reduceRegion({
    reducer: ee.Reducer.sum().group({groupField: 1, groupName: 'class'}),
    geometry: roi,
    scale: 30,
    maxPixels: 1e13
  });
  print(label + ' area by class (km^2):', result);
  return result;
}
areaByClass(classified2019, '2019');
areaByClass(classified2024, '2024');

// Per-class proportion chart (stacked comparison)
function classHist(img) {
  return ee.Dictionary(img.reduceRegion({
    reducer: ee.Reducer.frequencyHistogram(),
    geometry: roi,
    scale: 30,
    maxPixels: 1e13
  }).get('class'));
}
var h2019 = classHist(classified2019);
var h2024 = classHist(classified2024);
print('2019 pixel counts by class:', h2019);
print('2024 pixel counts by class:', h2024);

// 2019 -> 2024 transition map.  Code each pixel as  from*10 + to
var transition = classified2019.multiply(10).add(classified2024).rename('transition');
Map.addLayer(transition.randomVisualizer(), {}, 'Transition 2019->2024', false);

// Highlights that usually matter for Sonoma (post-wildfire recovery era)
var forestLoss = classified2019.eq(1).and(classified2024.neq(1));
var forestGain = classified2019.neq(1).and(classified2024.eq(1));
var builtGain  = classified2019.neq(5).and(classified2024.eq(5));
Map.addLayer(forestLoss.selfMask(), {palette: ['#ff0000']}, 'Forest LOSS 2019->2024', true);
Map.addLayer(forestGain.selfMask(), {palette: ['#00ffff']}, 'Forest GAIN 2019->2024', false);
Map.addLayer(builtGain.selfMask(),  {palette: ['#ff00ff']}, 'Built-up GAIN 2019->2024', false);


// ============================================================
// 10. Legend
// ============================================================
var legend = ui.Panel({style: {position: 'bottom-left', padding: '8px'}});
legend.add(ui.Label('Land cover classes', {fontWeight: 'bold'}));
for (var i = 0; i < CLASS_NAMES.length; i++) {
  legend.add(ui.Panel({
    widgets: [
      ui.Label('', {backgroundColor: CLASS_PALETTE[i],
                    padding: '8px', margin: '0 6px 0 0'}),
      ui.Label(CLASS_NAMES[i])
    ],
    layout: ui.Panel.Layout.Flow('horizontal')
  }));
}
Map.add(legend);


// ============================================================
// 11. Exports (uncomment to run)
// ============================================================
// Export.image.toDrive({
//   image:       classified2019.toByte(),
//   description: 'sonoma_landcover_2019',
//   region:      roi,
//   scale:       30,
//   maxPixels:   1e13
// });
// Export.image.toDrive({
//   image:       classified2024.toByte(),
//   description: 'sonoma_landcover_2024',
//   region:      roi,
//   scale:       30,
//   maxPixels:   1e13
// });
