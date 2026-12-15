# 《疯狂动物城》动态头像（10 款）

朱迪、尼克、闪电、牛局长、豹警官、夏奇羊、羊副市长、狮市长、兔妈妈、兔爸爸。角色画面来自[迪士尼日本官网《疯狂动物城》角色图库](https://www.disney.co.jp/fc/zootopia/character/flash)，版权归 Disney。兔爸爸和兔妈妈分别从官方双人图裁成独立头像。

动效是基于官方原画制作的轻微偏头和视差循环，不是电影原动画或实时 3D 模型。项目维护方已确认本次将这 10 款头像纳入公开仓库及 Ocira 安装包的授权；该确认不代表素材可以在其他项目中复用。替换或新增素材时，请另行核对授权。

每款采用一张横向 WebP 精灵图，24 帧，每帧 160 × 160 像素，无外部请求。选择器悬停、键盘聚焦或选中时预览。系统启用减少动态效果时显示首帧。

有权使用的素材准备好后，可运行：
```sh
python3 apps/desktop/scripts/avatars/animate_portraits.py /path/to/input-stills apps/desktop/src/assets/bot-avatar-3d preview.gif
```
输入文件名和构图坐标见脚本中的 SPEC。需要 Pillow、NumPy、SciPy，以及 DejaVu Sans（或将脚本中的字体路径改为本机字体）。
