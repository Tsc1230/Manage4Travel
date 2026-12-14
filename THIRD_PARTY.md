# 第三方资源与许可

项目根目录的代码许可仅适用于项目原创代码。部署、分发或修改时，请同时保留下列资料的署名和许可。

## 地图与地点

- `public/kyoto/*.pbf` 为京都示例的 15 块矢量地图，来自 [OpenFreeMap](https://openfreemap.org/)，采用 [© OpenMapTiles](https://openmaptiles.org/) 的数据规范。底层地图数据 © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)，以 [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。
- `src/kyoto-walk.json` 为京都首日示例步行路线，使用 [FOSSGIS OSRM](https://routing.openstreetmap.de/about.html) 生成，数据来自 © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)，按 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供。其他行程的虚线连接仅表示地点顺序。发现地图数据错误可[反馈给 OpenStreetMap](https://www.openstreetmap.org/fixthemap)。
- 上述数据文件与应用代码分开授权。若分发修改过的地图数据库，请遵守 ODbL 对署名、相同许可和数据获取方式的要求。界面中的地图署名和版权链接应保持可见。
- 部署时请遵守 [OpenFreeMap 使用条款](https://openfreemap.org/tos/) 和 [OpenStreetMap 栅格瓦片使用政策](https://operations.osmfoundation.org/policies/tiles/)。请勿批量下载或预抓取 OpenStreetMap 公共栅格瓦片。地名搜索可使用 [Photon](https://github.com/komoot/photon)，若有大量请求，请通过 `PHOTON_URL` 配置自己的服务。

## 照片

`public/photos/*.jpg` 来自 Unsplash，按 [Unsplash License](https://unsplash.com/license) 用作封面和地点示意图。图片已缩小并压缩。照片作者和作品链接见 [PHOTO_CREDITS.md](PHOTO_CREDITS.md)。请勿将未经实质改动的照片单独出售，或将它们汇集为同类图片服务。

## 软件依赖

依赖版本由 `package-lock.json` 锁定。构建时 `scripts/notices.mjs` 将生产依赖的许可证和本页来源汇总到 `dist/notices.txt`，可在网站的地图署名区打开。

Docker 构建还会安装 [OpenAI Codex CLI](https://github.com/openai/codex) 和独立阅读服务用的 [Playwright Core](https://github.com/microsoft/playwright)，两者采用 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)。阅读服务使用 Debian 的 [Chromium](https://www.chromium.org/) 软件包，组件的版权和许可说明保留在镜像的 `/usr/share/doc/` 中。
