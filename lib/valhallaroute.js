"use strict";

// OpenStreetMapのデータで徒歩経路を地図上に描く（Valhalla）。
// config-user.jsonc の directions.provider を "valhalla" にすると有効になる。
class ValhallaRoute {
    constructor() {
        this.sourceId = "valhalla-route";
        this.casingLayerId = "valhalla-route-casing";
        this.lineLayerId = "valhalla-route-line";
        this.originLayerId = "valhalla-route-origin";
        this.geojson = null;
        this.lastRequestAt = 0;
        this.styleHookAdded = false;
    }

    get settings() {
        return {
            url: "https://valhalla1.openstreetmap.de/route",
            costing: "pedestrian",
            language: "ja-JP",
            minIntervalMs: 1500,    // 公開サーバーは1秒に1回まで
            googleLink: true,
            lineColor: "#1a73e8",
            ...(Conf.directions?.valhalla ?? {})
        };
    }

    isEnabled() {
        return Conf.directions?.use === true && Conf.directions?.provider === "valhalla";
    }

    // Valhallaの経路形状（6桁精度のエンコード済みポリライン）を [経度, 緯度] の配列にする
    decode(encoded, precision = 6) {
        const factor = Math.pow(10, precision);
        const coordinates = [];
        let index = 0, lat = 0, lng = 0;
        while (index < encoded.length) {
            for (const axis of ["lat", "lng"]) {
                let result = 0, shift = 0, byte;
                do {
                    byte = encoded.charCodeAt(index++) - 63;
                    result |= (byte & 0x1f) << shift;
                    shift += 5;
                } while (byte >= 0x20);
                const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
                if (axis === "lat") lat += delta; else lng += delta;
            }
            coordinates.push([lng / factor, lat / factor]);
        }
        return coordinates;
    }

    getCurrentPosition() {
        return new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
                reject(new Error("geolocation_unsupported"));
                return;
            }
            navigator.geolocation.getCurrentPosition(
                position => resolve([position.coords.longitude, position.coords.latitude]),
                error => reject(error),
                { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
            );
        });
    }

    async routeToOsmid(osmid) {
        const destination = cMapMaker.getDirectionsLngLat?.(osmid);
        if (!destination) {
            this.showMessage(this.text("route_error_destination"));
            return;
        }
        return this.routeTo(destination);
    }

    async routeTo(destination) {
        const settings = this.settings;
        const now = Date.now();
        if (now - this.lastRequestAt < settings.minIntervalMs) return;
        this.lastRequestAt = now;

        this.showMessage(this.text("route_locating"));
        let origin;
        try {
            origin = await this.getCurrentPosition();
        } catch (error) {
            console.log("ValhallaRoute: geolocation failed", error);
            this.showMessage(this.text("route_error_location"));
            return;
        }

        this.showMessage(this.text("route_searching"));
        const body = {
            locations: [
                { lon: origin[0], lat: origin[1] },
                { lon: destination[0], lat: destination[1] }
            ],
            costing: settings.costing,
            directions_options: { language: settings.language, units: "kilometers" }
        };
        let json;
        try {
            const response = await fetch(settings.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            json = await response.json();
            if (!response.ok) throw new Error(json?.error || `HTTP ${response.status}`);
        } catch (error) {
            console.log("ValhallaRoute: routing failed", error);
            this.showMessage(this.text("route_error_route"));
            return;
        }

        const trip = json?.trip;
        const coordinates = (trip?.legs ?? []).flatMap(leg => this.decode(leg.shape ?? ""));
        if (coordinates.length < 2) {
            this.showMessage(this.text("route_error_route"));
            return;
        }
        this.geojson = {
            type: "FeatureCollection",
            features: [
                { type: "Feature", properties: { role: "route" }, geometry: { type: "LineString", coordinates } },
                { type: "Feature", properties: { role: "origin" }, geometry: { type: "Point", coordinates: coordinates[0] } }
            ]
        };
        this.draw();
        this.fitRoute(coordinates);
        this.showSummary(trip.summary ?? {}, destination);
    }

    draw() {
        const map = mapLibre.map;
        if (!map || !this.geojson) return;
        if (!this.styleHookAdded) {
            // 背景地図を切り替えるとレイヤーが消えるので描き直す
            map.on("style.load", () => this.draw());
            this.styleHookAdded = true;
        }
        const source = map.getSource(this.sourceId);
        if (source) {
            source.setData(this.geojson);
            return;
        }
        map.addSource(this.sourceId, { type: "geojson", data: this.geojson });
        map.addLayer({
            id: this.casingLayerId, type: "line", source: this.sourceId,
            filter: ["==", ["get", "role"], "route"],
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.9 }
        });
        map.addLayer({
            id: this.lineLayerId, type: "line", source: this.sourceId,
            filter: ["==", ["get", "role"], "route"],
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": this.settings.lineColor, "line-width": 5 }
        });
        map.addLayer({
            id: this.originLayerId, type: "circle", source: this.sourceId,
            filter: ["==", ["get", "role"], "origin"],
            paint: {
                "circle-radius": 7, "circle-color": this.settings.lineColor,
                "circle-stroke-color": "#ffffff", "circle-stroke-width": 3
            }
        });
    }

    fitRoute(coordinates) {
        const map = mapLibre.map;
        if (!map) return;
        const bounds = coordinates.reduce(
            (b, c) => b.extend(c),
            new maplibregl.LngLatBounds(coordinates[0], coordinates[0])
        );
        map.fitBounds(bounds, { padding: 60, maxZoom: 18, duration: 800 });
    }

    clear() {
        const map = mapLibre.map;
        this.geojson = null;
        if (map) {
            for (const id of [this.originLayerId, this.lineLayerId, this.casingLayerId]) {
                if (map.getLayer(id)) map.removeLayer(id);
            }
            if (map.getSource(this.sourceId)) map.removeSource(this.sourceId);
        }
        this.panel()?.remove();
    }

    panel(create = false) {
        let element = document.getElementById("valhalla-route-panel");
        if (!element && create) {
            element = document.createElement("div");
            element.id = "valhalla-route-panel";
            element.setAttribute("role", "status");
            document.body.append(element);
        }
        return element;
    }

    showMessage(message) {
        const element = this.panel(true);
        element.replaceChildren();
        const text = document.createElement("span");
        text.textContent = message;
        element.append(text, this.closeButton());
    }

    showSummary(summary, destination) {
        const element = this.panel(true);
        element.replaceChildren();
        const km = Number(summary.length);
        const minutes = Math.max(1, Math.round(Number(summary.time) / 60));
        const distance = km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
        const text = document.createElement("span");
        text.textContent = `${this.text("route_walk")} ${minutes}${this.text("route_minutes")}（${distance}）`;
        element.append(text);

        if (this.settings.googleLink) {
            const link = document.createElement("a");
            const url = new URL("https://www.google.com/maps/dir/");
            url.searchParams.set("api", "1");
            url.searchParams.set("destination", `${destination[1]},${destination[0]}`);
            url.searchParams.set("travelmode", "walking");
            link.href = url.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = "Google";
            link.title = this.text("route_google");
            element.append(link);
        }
        const credit = document.createElement("small");
        credit.textContent = "© OpenStreetMap / Valhalla (FOSSGIS)";
        element.append(credit, this.closeButton());
    }

    closeButton() {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn-close";
        button.setAttribute("aria-label", this.text("route_clear"));
        button.addEventListener("click", () => this.clear());
        return button;
    }

    text(key) {
        const fallback = {
            route_locating: "現在地を確認しています…",
            route_searching: "経路を探しています…",
            route_walk: "徒歩",
            route_minutes: "分",
            route_clear: "経路を消す",
            route_google: "Googleマップで開く（外部サイト）",
            route_error_location: "現在地を取得できませんでした。位置情報の利用を許可してください。",
            route_error_route: "経路が見つかりませんでした。",
            route_error_destination: "目的地の位置が分かりませんでした。"
        };
        const value = typeof glot !== "undefined" ? glot.get(key) : "";
        return value && value !== key ? value : fallback[key];
    }
}

const valhallaRoute = new ValhallaRoute();
