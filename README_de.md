<p align="center">
  <img src="admin/openwa.png" alt="OpenWA Logo" width="200"/>
</p>

# ioBroker.openwa

[![NPM version](https://img.shields.io/npm/v/iobroker.openwa.svg)](https://www.npmjs.com/package/iobroker.openwa)
[![Downloads](https://img.shields.io/npm/dm/iobroker.openwa.svg)](https://www.npmjs.com/package/iobroker.openwa)
![GitHub license](https://img.shields.io/github/license/ThorstenBoettler/ioBroker.openwa?color=green)
![GitHub last commit](https://img.shields.io/github/last-commit/ThorstenBoettler/ioBroker.openwa)

<!-- [![NPM version](https://img.shields.io/npm/v/iobroker.openwa.svg)](https://www.npmjs.com/package/iobroker.openwa)-->
<!-- [![Downloads](https://img.shields.io/npm/dm/iobroker.openwa.svg)](https://www.npmjs.com/package/iobroker.openwa) -->
<!-- ![Number of Installations](https://iobroker.live/badges/openwa-installed.svg) -->
<!-- ![Current version in stable repository](https://iobroker.live/badges/openwa-stable.svg) -->
<!-- [![NPM](https://nodei.co/npm/iobroker.openwa.png?downloads=true)](https://nodei.co/npm/iobroker.openwa/) -->


**Tests:** ![Test and Release](https://github.com/ThorstenBoettler/ioBroker.openwa/workflows/Test%20and%20Release/badge.svg)

---

## ioBroker Adapter für Open-WA (WhatsApp)

Dieser Adapter verbindet **ioBroker** mit einer laufenden [Open-WA](https://github.com/rmyndharis/OpenWA)-Instanz und ermöglicht das Senden von WhatsApp-Nachrichten direkt aus Blockly-Skripten, JavaScript-Skripten und Automationen heraus.

> **Disclaimer:** Dieser Adapter ist kein offizielles Produkt von WhatsApp oder Meta. Die Nutzung erfolgt auf eigene Verantwortung und muss den [WhatsApp Terms of Service](https://www.whatsapp.com/legal/terms-of-service) entsprechen. „WhatsApp" ist eine eingetragene Marke von Meta Platforms, Inc.

---

## Inhaltsverzeichnis

- [Voraussetzungen](#voraussetzungen)
- [Installation](#installation)
- [Konfiguration](#konfiguration)
  - [Open-WA in Docker](#open-wa-in-docker)
  - [WhatsApp verknüpfen (QR-Code)](#whatsapp-verknüpfen-qr-code)
  - [Tab Test](#tab-test)
- [Verwendung](#verwendung)
  - [Blockly](#blockly)
  - [JavaScript / Skript-Adapter](#javascript--skript-adapter)
- [Nachrichtentypen](#nachrichtentypen)
- [Datenpunkte](#datenpunkte)
- [Changelog](#changelog)
- [Lizenz](#lizenz)

---

## Voraussetzungen

- **ioBroker** mit `js-controller >= 6.0.11` und `admin >= 7.7.2`
- **Node.js >= 22**
- Ein **Open-WA**-Server, entweder
  - ein vorhandener, über HTTP erreichbar (z. B. `http://192.168.1.x:2785`), mit API-Token, oder
  - einer, den der Adapter in **Docker** betreibt (siehe [Open-WA in Docker](#open-wa-in-docker))

---

## Installation

Den Adapter über die **ioBroker Admin-Oberfläche** installieren:

1. Admin → Adapter → Suche nach `openwa`
2. Auf „Installieren" klicken
3. Eine neue Instanz anlegen

---

## Konfiguration

Nach der Installation die Adapterinstanz öffnen. Es sind drei Felder auszufüllen:

| Feld | Beschreibung | Beispiel |
|---|---|---|
| **Open-WA Server URL** | Vollständige URL inkl. Port zur Open-WA REST-API | `http://192.168.1.100:2785` |
| **API Token** | Der API-Schlüssel der Open-WA-Instanz (wird verschlüsselt gespeichert) | `mein-geheimer-token` |
| **Session ID** | ID oder Name der WhatsApp-Sitzung in Open-WA (ein Name wird automatisch in die ID übersetzt) | `my-bot` |

Nach dem Speichern versucht der Adapter automatisch, eine Verbindung zur Open-WA-API herzustellen. Die Verbindung wird alle 60 Sekunden erneut geprüft. `openwa.0.info.connection` ist nur `true`, wenn Open-WA erreichbar ist, der API-Key akzeptiert wird und die WhatsApp-Sitzung eingeloggt ist (Status `ready`). Wartet die Sitzung auf einen QR-Scan oder ist sie getrennt, gilt die Instanz als nicht verbunden, und im Log steht, was zu tun ist. Der aktuelle Sitzungsstatus steht in `openwa.0.info.sessionStatus`.

### Open-WA in Docker

Statt Open-WA selbst zu betreiben, kann der Adapter es übernehmen: in den Instanzeinstellungen **Open-WA in Docker ausführen** aktivieren. Die Option wird nur angeboten, wenn auf dem Host der Instanz Docker verfügbar ist.

- Der Adapter startet mit Hilfe von `@iobroker/plugin-docker` das offizielle Image `ghcr.io/rmyndharis/openwa`. Die Version ist fest: Eine neue Open-WA-Version kommt mit einer neuen Adapterversion.
- Docker wird auf einem **64-Bit**-System benötigt (amd64 oder arm64). Der erste Start lädt das Image herunter (etwa 550 MB, auf der Festplatte mehr) und dauert einige Minuten. Mit der Engine `whatsapp-web.js` braucht Open-WA etwa 300–500 MB RAM pro Sitzung.
- **WhatsApp-Engine:** `whatsapp-web.js` (empfohlen) betreibt einen Browser im Container: mehr RAM, geringeres Sperrrisiko. `Baileys` braucht wenig RAM, wird von WhatsApp aber leichter erkannt.
- **IP und Port:** Standardmäßig ist der Container unter `127.0.0.1:2785` erreichbar, also nur von diesem Rechner. Eine andere Adresse wählen, um das Open-WA-Dashboard von anderen Geräten zu öffnen. Das Feld Server-URL wird in diesem Modus nicht verwendet.
- **API-Token:** Der Adapter erzeugt es vor dem ersten Start des Containers und speichert es verschlüsselt. Open-WA behält das Token seines ersten Starts: danach nicht mehr ändern. Es wird auch für die Anmeldung im Open-WA-Dashboard benötigt.
- Die Daten von Open-WA, auch die verknüpfte WhatsApp-Sitzung, liegen im Docker-Volume `iob_openwa_0_openwa_data`, das im ioBroker-Backup enthalten ist.
- Der Container läuft weiter, wenn die Instanz stoppt, außer **Container stoppen, wenn die Instanz stoppt** ist aktiviert. Wird die Docker-Option abgeschaltet, wird der Container gestoppt (nicht gelöscht).

### WhatsApp verknüpfen (QR-Code)

Die Sitzung lässt sich direkt in den Instanzeinstellungen verknüpfen, mit Open-WA in Docker ebenso wie mit einem vorhandenen Server:

1. Einen Sitzungsnamen eintragen (oder das Feld leer lassen, dann wird `iobroker` verwendet).
2. Auf **Sitzung starten und QR-Code anzeigen** klicken. Der Adapter legt die Sitzung an, falls sie noch nicht existiert, und startet sie.
3. Den QR-Code unter dem Button mit WhatsApp auf dem Handy scannen: Einstellungen → Verknüpfte Geräte → Gerät hinzufügen.
4. Wurde der Sitzungsname automatisch eingetragen, die Einstellungen speichern.

Der QR-Code wird alle paar Sekunden erneuert und verschwindet, sobald die Sitzung verknüpft ist (Status `ready`). Er steht auch im Datenpunkt `openwa.0.info.qrCode` (HTML), z. B. um ihn in einer VIS anzuzeigen.

### Tab Test

Der Tab **Test** in den Instanzeinstellungen sendet eine Nachricht mit den gespeicherten Einstellungen: privaten Chat oder Gruppenchat wählen, Empfänger und Nachrichtentyp eintragen (Text, oder Bild, Video, Audio, Dokument über eine öffentliche URL) und auf **Testnachricht senden** klicken. Der Tab zeigt außerdem, ob die Instanz sendebereit ist, und den Sitzungsstatus.

---

## Verwendung

### Blockly

Der Adapter stellt einen eigenen **Blockly-Baustein** bereit. Dieser ist im Blockly-Editor unter **„Sendeto"** → **„WhatsApp (Open-WA)"** zu finden.

Der Baustein bietet folgende Einstellmöglichkeiten:

| Feld | Beschreibung |
|---|---|
| **Instanz** | Adapterinstanz (z. B. `openwa.0`) |
| **Chat-Typ** | `Privater Chat` oder `Gruppen Chat` |
| **Nachrichtentyp** | Text, Bild, Video, Audio/Sprache, Dokument |
| **Nachricht** | Der Nachrichtentext (bei Textnachrichten) |
| **ChatID** | Telefonnummer oder Gruppen-ID des Empfängers |
| **URL** | Öffentliche URL einer Mediendatei (optional, für Mediennachrichten) |
| **Base64 String** | Base64-kodierte Mediendatei (optional, Alternative zur URL) |
| **MIME-Type** | Medientyp der Datei (oder `auto` für automatische Erkennung) |
| **Caption** | Bildunterschrift für Bild-/Videonachrichten (optional) |
| **Ergebnis in** | Variable, in der das Sendeergebnis gespeichert wird |

**Hinweis zur ChatID:**
- Für private Chats: Telefonnummer im internationalen Format mit Ländervorwahl, z. B. `4915112345678`. `+`, eine führende `00`, Leerzeichen und `-` werden automatisch entfernt (`+49 151 123-45678` funktioniert). Nummern ohne Ländervorwahl (`0151…`) werden abgelehnt.
- Für Gruppen: Die interne WhatsApp-Gruppen-ID, z. B. `123456789-1620000000`
- `@c.us` bzw. `@g.us` werden automatisch angehängt. Eine ID, die bereits ein `@` enthält (z. B. `…@lid`), wird unverändert verwendet.

---

### JavaScript / Skript-Adapter

Nachrichten können auch direkt per `sendTo` aus JavaScript-Skripten gesendet werden:

**Textnachricht:**

```javascript
sendTo('openwa.0', 'send', {
    to: '4915112345678',
    text: 'Hallo aus ioBroker!',
    type: 'private'   // 'private' oder 'group'
}, result => {
    if (result.success) {
        console.log('Nachricht gesendet, ID: ' + result.id);
    } else {
        console.error('Fehler: ' + JSON.stringify(result.error));
    }
});
```

**Bildnachricht per URL:**

```javascript
sendTo('openwa.0', 'send', {
    to: '4915112345678',
    type: 'private',
    msgType: 'image',
    url: 'https://example.com/bild.jpg',
    caption: 'Das ist ein Bild'
}, result => {
    console.log(result);
});
```

**Bildnachricht per Base64:**

```javascript
sendTo('openwa.0', 'send', {
    to: '4915112345678',
    type: 'private',
    msgType: 'image',
    base64: '<BASE64_STRING>',
    mimeType: 'image/jpeg',
    caption: 'Kamerabild'
}, result => {
    console.log(result);
});
```

---

## Nachrichtentypen

| `msgType` | Beschreibung | Benötigte Felder |
|---|---|---|
| `text` | Einfache Textnachricht | `text` |
| `image` | Bild (JPEG, PNG, WebP) | `url` oder `base64`, optional `caption` |
| `video` | Videodatei (MP4) | `url` oder `base64`, optional `caption` |
| `audio` | Audiodatei / Sprachnachricht (MP3, OGG) | `url` oder `base64` |
| `document` | Beliebige Datei als Dokument (z. B. PDF) | `url` oder `base64`, optional `filename` |

Bei Mediennachrichten kann optional ein `filename` angegeben werden (z. B. `bericht.csv`). Ohne Angabe wird der Dateiname aus Nachrichtentyp und MIME-Type gebildet (z. B. `image.jpg`).

**Rückgabewert (`result`):** immer ein Objekt (bis 0.0.4 teilweise ein JSON-String).

```json
{
  "success": true,
  "status": 200,
  "id": "ABCDEF1234567890",
  "timestamp": 1716000000
}
```

Im Fehlerfall:

```json
{
  "success": false,
  "status": 401,
  "error": { ... }
}
```

`status` gibt es nur, wenn Open-WA geantwortet hat. Bei Prüf- oder Netzwerkfehlern (z. B. leerer Empfänger) ist `error` ein Text.

---

## Datenpunkte

| Datenpunkt | Typ | Beschreibung |
|---|---|---|
| `openwa.0.info.connection` | `boolean` | `true`, wenn Open-WA erreichbar und die WhatsApp-Sitzung bereit ist |
| `openwa.0.info.sessionStatus` | `string` | Status der WhatsApp-Sitzung in Open-WA: `ready`, `qr_ready`, `disconnected`, … (`unknown`, wenn er nicht lesbar ist) |
| `openwa.0.info.qrCode` | `string` | QR-Code zum Verknüpfen der Sitzung als HTML (`<img>`), leer, wenn kein QR-Code nötig ist |

---

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**
* (Thorsten Böttler) Admin 7.6.20 oder neuer wird benötigt, der Konfigurationsdialog passt sich an alle Bildschirmgrößen an
* (Thorsten Böttler) npm-Installationsanleitung aus der README entfernt, bitte über die Admin-Oberfläche installieren
* (Thorsten Böttler) Tests laufen auch mit Node.js 26, der Release-Job nutzt Node.js 24
* (Thorsten Böttler) Dependabot mit 7 Tagen Wartezeit und dem Standard-Auto-Merge-Workflow von ioBroker, `@iobroker/types` und `@types/node` 22 als Dev-Abhängigkeiten
* (@GermanBluefox) Open-WA kann optional in Docker laufen (Image 0.36.0, verwaltet mit `@iobroker/plugin-docker`), das API-Token für den Container wird automatisch erzeugt
* (@GermanBluefox) Die WhatsApp-Sitzung kann in den Instanzeinstellungen angelegt, gestartet und per QR-Code verknüpft werden; neuer Datenpunkt `info.qrCode`
* (@GermanBluefox) Admin 7.7.2 oder neuer wird benötigt
* (@GermanBluefox) Die Instanzeinstellungen sind in die Tabs Server, WhatsApp-Sitzung und Test aufgeteilt; der Tab Test sendet eine Testnachricht

### 0.2.0 (2026-12-11)
* (Thorsten Böttler) Verbindungsprüfung prüft auch die WhatsApp-Sitzung: `info.connection` ist nur `true`, wenn die Sitzung `ready` ist, neuer Datenpunkt `info.sessionStatus`
* (Thorsten Böttler) Als Session-ID kann auch der Sitzungsname eingetragen werden, er wird automatisch aufgelöst
* (Thorsten Böttler) Telefonnummern mit `+`, `00`, Leerzeichen oder `-` werden akzeptiert, IDs mit `@` (z. B. `@lid`) werden nicht mehr verändert
* (Thorsten Böttler) Empfängernummern stehen nicht mehr im Info-Log
* (Thorsten Böttler) Übersetzungen des Adaptertitels korrigiert, Adapter-Icon auf 512×512 verkleinert
* (Thorsten Böttler) Abhängigkeiten aktualisiert
* (Thorsten Böttler) Dependabot-Konfiguration und Auto-Merge-Workflow repariert, Typprüfung läuft wieder fehlerfrei

### 0.1.0 (2026-12-11)
* (Thorsten Böttler) Behoben: Im Blockly-Baustein gewählte Gruppenchats wurden als Privatchat gesendet
* (Thorsten Böttler) Breaking: Der `sendTo`-Callback erhält jetzt immer ein Objekt, `JSON.parse(result)` ist nicht mehr nötig
* (Thorsten Böttler) Verbindung zu Open-WA wird alle 60 Sekunden geprüft
* (Thorsten Böttler) API-Token als Passwortfeld und vor anderen Adaptern geschützt
* (Thorsten Böttler) Optionaler `filename` für Mediennachrichten, Standard-Dateiname passend zum MIME-Type
* (Thorsten Böttler) Timeout für Anfragen, Slash am Ende der Server-URL, Prüfung auf fehlende Session-ID, Nachrichtentext nur im Debug-Log
* (Thorsten Böttler) Unit-Tests für die Sendelogik

### 0.0.4 (2026-12-10)
* (ulises2k) Video-, Audio- und Dokumentnachrichten wurden fälschlich an den Bild-Endpunkt gesendet, behoben (#10)
* (Thorsten Böttler) `@iobroker/testing` auf 6.x aktualisiert (Kompatibilität mit js-controller 8)

### 0.0.3 (2026-05-24)
* Fehlende Übersetzungen hinzugefügt

### 0.0.2 (2026-05-23)
* README.md aktualisiert

### 0.0.1 (2026-05-22)
* (Thorsten Böttler) Erstveröffentlichung
* Senden von Text-, Bild-, Video-, Audio- und Dokumentnachrichten
* Blockly-Integration mit vollständigem Baustein
* Verschlüsselte Speicherung des API-Tokens
* Verbindungsstatusanzeige über `info.connection`

---

## Lizenz

MIT License

Copyright (c) 2026 Thorsten Böttler <thorsten.boettler@freenet.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
