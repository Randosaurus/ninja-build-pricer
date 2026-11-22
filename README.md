# Ninja Build Pricer

Userscript for [poe.ninja](https://poe.ninja) (Path of Exile 1 and 2). Prices the items and gems of a build and shows the total.

Installation: install the Tampermonkey browser add-on, then open the [raw script file](https://gitea.com/Rando/ninja-build-pricer/raw/branch/main/ninja-build-pricer.user.js) and click Install. Tampermonkey checks for updates on its own.

## Usage

Open a build on poe.ninja and click the Build Pricer button (can be moved by dragging). Collect the items, then press GET PRICES.

The list shows the median price, the lowest price and the share of the total for each item, grouped into Gear, Jewels, Flasks and Gems, plus the total. Results are saved per build.

## Collecting items

* **COLLECT 1 BY 1** opens the items one after another. The mods are chosen in ninja's item window. "Add to list" adds the item, "Skip" skips it. Hotkeys: Numpad + adds, Numpad - skips.
* **COLLECT ALL** adds all items with ninja's default mods. The default search is narrow, so some items return no results.
* While COLLECT 1 BY 1 is running, ninja's own Trade button on an item adds that item.
* Trinkets (Path of Exile 1) are ignored. Charms (Path of Exile 2) count as gear slots.
* Builds with an Animated Guardian or a Mercenary (Path of Exile 1) get a box for each. Their items are priced in a group of their own.

## List

* **What to collect/price:** Gear, Jewels, Flasks, Gems. Unticked categories are skipped when collecting and when pricing.
* **Checkbox** on an entry: include it in GET PRICES and in the total. The checkbox in the header of a group does this for all its entries.
* **✎** re-opens an entry's item window to pick its mods again, overwriting it.
* **✕** removes an entry.
* The item name opens its search on the trade site.
* Skipped or removed items can be added again: COLLECT 1 BY 1 goes through them again, COLLECT ALL asks whether to add them.
* **CLEAR** empties the list of the current build.
* **EXPORT** saves the list with all prices as a .txt file. Unticked categories are included but marked and not counted in the total.

## Prices

Item prices: median of the first 10 listings on pathofexile.com/trade, and the lowest listing. Currency rates come from poe.ninja. Prices are shown in div from one divine upwards, otherwise in chaos (Path of Exile 1) or exalted (Path of Exile 2).

Gems: Path of Exile 1 prices all gems, Path of Exile 2 only lineage support gems. Gem prices come from poe.ninja and are not checked against the trade site.

