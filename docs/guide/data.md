# Public data list

> For: anyone who wants to know which public datasets kazamap can import, and under which license.
> Generated from the global layers (`shared/plugin/global`) by `api/test/golden/guide_data.ts`. Do not edit by hand; run `UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts` in `api/` after changing them.

---

## 1. About this list

These are the public datasets you can pick under "Import open data" in the import screen. Which ones appear depends on the countries and regions enabled in System settings (the global ones always appear). This page lists the global ones; each region pack lists its own in its guide (§3).

- **Fetch**: kazamap downloads the data from the publisher when you import it (the administrator can turn this off with `import.scenario_fetch`)
- **Download**: you download the file from the publisher yourself and hand it to kazamap. The import screen shows the steps
- **Register**: the publisher requires registration before you can download

Check the publisher's terms before you use or publish the data. The license class is a summary; the full terms are shown in the import screen and on the publisher's page (the data name links to it), and the publisher's terms always win.

## 2. Global

18 datasets.

| Data | Publisher | License class | How |
|---|---|---|---|
| [Natural Earth › Admin 0 – Countries (1:10m)](https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-0-countries/) | Natural Earth (NACIS) | Public domain | Fetch |
| [Natural Earth › Admin 1 – States, provinces (1:10m)](https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-1-states-provinces/) | Natural Earth (NACIS) | Public domain | Fetch |
| [Natural Earth › Populated places (1:10m)](https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-populated-places/) | Natural Earth (NACIS) | Public domain | Fetch |
| [geoBoundaries (William & Mary) › Country boundaries (ADM0, per country)](https://www.geoboundaries.org/) | geoBoundaries (William & Mary geoLab) | Open data | Fetch |
| [geoBoundaries (William & Mary) › First-level divisions (ADM1: states, provinces, …)](https://www.geoboundaries.org/) | geoBoundaries (William & Mary geoLab) | Open data | Fetch |
| [geoBoundaries (William & Mary) › Second-level divisions (ADM2: districts, counties, …)](https://www.geoboundaries.org/) | geoBoundaries (William & Mary geoLab) | Open data | Fetch |
| [geoBoundaries (William & Mary) › Third-level divisions (ADM3)](https://www.geoboundaries.org/) | geoBoundaries (William & Mary geoLab) | Open data | Fetch |
| [geoBoundaries (William & Mary) › Fourth-level divisions (ADM4)](https://www.geoboundaries.org/) | geoBoundaries (William & Mary geoLab) | Open data | Fetch |
| [HDX (UN OCHA) › COD-AB Country boundaries (admin0, per country)](https://data.humdata.org/dashboards/cod) | UN OCHA and national agencies | Open data | Fetch |
| [HDX (UN OCHA) › COD-AB First-level divisions (admin1: states, provinces, …)](https://data.humdata.org/dashboards/cod) | UN OCHA and national agencies | Open data | Fetch |
| [HDX (UN OCHA) › COD-AB Second-level divisions (admin2: districts, counties, …)](https://data.humdata.org/dashboards/cod) | UN OCHA and national agencies | Open data | Fetch |
| [HDX (UN OCHA) › COD-AB Third-level divisions (admin3)](https://data.humdata.org/dashboards/cod) | UN OCHA and national agencies | Open data | Fetch |
| [HDX (UN OCHA) › COD-AB Fourth-level divisions (admin4)](https://data.humdata.org/dashboards/cod) | UN OCHA and national agencies | Open data | Fetch |
| [GADM › Administrative areas (per country, all levels)](https://gadm.org/) | GADM | Non-commercial only | Download |
| [WorldPop (University of Southampton) › Population (100 m, per country)](https://hub.worldpop.org/project/categories?id=3) | WorldPop (University of Southampton) | Open data | Fetch |
| [WorldPop (University of Southampton) › Population (1 km, world)](https://hub.worldpop.org/project/categories?id=3) | WorldPop (University of Southampton) | Open data | Fetch |
| [Microsoft › Building footprints (world)](https://github.com/microsoft/GlobalMLBuildingFootprints) | Microsoft | Open data | Fetch |
| [Google › Building footprints (Open Buildings)](https://sites.research.google/gr/open-buildings/) | Google | Open data | Fetch |

## 3. Region packs

Each region pack lists its public data in its own guide. The guides of the packs in this kazamap are listed here (nothing is listed when the build has none):

<!-- kazamap:pack-guides data -->
