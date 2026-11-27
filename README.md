# AList / OpenList 存储

> alist-storage 0.2.6 · HydroOJ 插件

新版自研插件：把 Hydro 的文件存储接到 AList / OpenList 上，节省服务器磁盘（两者 HTTP API 完全一致，同一套代码，自动识别后端，自检页显示 `OpenList v4.x` / `AList v3.x`）。0.2.0 起明确分工：AList/OpenList 只放用户上传（附件 / 我的文件 / 课程资料 / 训练文件等），题目测试数据一律留在本机磁盘。0.2.2/

## 演示视频

> [观看中文配音介绍视频](https://github.com/robinchen12/hydro-addon-alist-storage/releases/tag/video)（1280×720，约 1 分钟）

## 功能

- 把 Hydro 的文件存储接到 AList / OpenList 上，节省服务器磁盘（两者 HTTP API 完全一致，同一套代码，自动识别后端，自检页显示 `OpenList v4.x` / `AList v3.x`）
- 0.2.0 起明确分工：AList/OpenList 只放用户上传（附件 / 我的文件 / 课程资料 / 训练文件等），题目测试数据一律留在本机磁盘

## 路由

控制面板 → 「AList / OpenList 存储自检」（`/manage/alist/storage`，加 `?json=1` 拿 JSON）；系统设置 → 「文件存储（AList / OpenList）」

## 安装

```bash
# 1. 放进 Hydro 的 addons 目录
git clone https://github.com/robinchen12/hydro-addon-alist-storage.git /root/.hydro/addons/alist-storage

# 2. 登记到 /root/.hydro/addon.json 的 addons 数组
#    形如 "/root/.hydro/addons/alist-storage"

# 3. 重启
pm2 restart hydrooj
```

## 配置

安装后在「控制面板 → 系统设置」中搜索 `alist-storage` 对应的配置项。部分插件需要先安装同站点的其他插件（如宠物/课程依赖硬币系统），请按「功能」一节说明准备。

## 兼容

- HydroOJ 5.x Community
- Node.js 18+

## License

MIT，详见 [LICENSE](./LICENSE)
