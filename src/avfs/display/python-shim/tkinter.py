"""tkinter 互換シム（本物の Tcl/Tk ではない）。

Wayland コンポジタ核の上に、Tk / Canvas / Button / Label / Entry /
Frame と pack / grid / place の最小サブセットを自前ラスタライズで
実装する。テキストは 5x7 ビットマップフォント（ASCII）＋内蔵日本語
グリフ（かな・記号・常用漢字表 2136 字全体の計 2335 字、未収録は豆腐枠。
生成は gen_jp_glyphs.py）。ttk 最小・
メニュー（多段サブメニュー）・PhotoImage 最小（PPM/PGM/PNG）・
Scrollbar と Canvas/Text/Listbox のスクロール連携・複数ルート/
Toplevel（各々独立 surface、イベントループは全ルート共有）も含む。

    import tkinter as tk
    root = tk.Tk()
    canvas = tk.Canvas(root, width=200, height=100)
    canvas.pack()
    canvas.create_rectangle(10, 10, 50, 50, fill="red")
    tk.Button(root, text="OK", command=root.destroy).pack()
    root.mainloop()
"""

import math
import time

import _avfs_display as _disp
from _avfs_unimplemented import (
    _UnimplementedFallback, module_unimplemented as _module_unimplemented)

__version__ = "0.0.0-avfs-shim"

# 定数
END = "end"
INSERT = "insert"
ANCHOR = "anchor"
ALL = "all"
N = "n"; S = "s"; E = "e"; W = "w"
NE = "ne"; NW = "nw"; SE = "se"; SW = "sw"
CENTER = "center"
LEFT = "left"; RIGHT = "right"; TOP = "top"; BOTTOM = "bottom"
BOTH = "both"; X = "x"; Y = "y"; NONE = "none"
HORIZONTAL = "horizontal"; VERTICAL = "vertical"
NORMAL = "normal"; DISABLED = "disabled"; ACTIVE = "active"
SUNKEN = "sunken"; RAISED = "raised"; GROOVE = "groove"
RIDGE = "ridge"; FLAT = "flat"; SOLID = "solid"

_NAMED_COLORS = {
    "black": (0, 0, 0), "white": (255, 255, 255), "red": (255, 0, 0),
    "green": (0, 128, 0), "lime": (0, 255, 0), "blue": (0, 0, 255),
    "yellow": (255, 255, 0), "cyan": (0, 255, 255),
    "magenta": (255, 0, 255), "gray": (128, 128, 128),
    "grey": (128, 128, 128), "lightgray": (211, 211, 211),
    "lightgrey": (211, 211, 211), "darkgray": (169, 169, 169),
    "orange": (255, 165, 0), "purple": (128, 0, 128),
    "brown": (165, 42, 42), "pink": (255, 192, 203),
    "navy": (0, 0, 128), "teal": (0, 128, 128), "olive": (128, 128, 0),
    "maroon": (128, 0, 0), "silver": (192, 192, 192),
    "gold": (255, 215, 0), "skyblue": (135, 206, 235),
    "lightblue": (173, 216, 230), "lightgreen": (144, 238, 144),
    "systembuttonface": (240, 240, 240),
    "systemwindow": (255, 255, 255),
}


def _parse_color(color, default=(0, 0, 0)):
    if color is None:
        return default
    if color == "":
        return None
    if isinstance(color, (tuple, list)) and len(color) == 3:
        return tuple(int(c) & 0xFF for c in color)
    s = str(color).strip().lower()
    if s in _NAMED_COLORS:
        return _NAMED_COLORS[s]
    if s.startswith("#") and len(s) == 7:
        return (int(s[1:3], 16), int(s[3:5], 16), int(s[5:7], 16))
    if s.startswith("#") and len(s) == 4:
        return tuple(int(c * 2, 16) for c in s[1:])
    return default


# 5x7 フォント（行ごとのビット列、MSB が左）
_FONT = {
    " ": [0, 0, 0, 0, 0, 0, 0],
    "!": [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0, 0b00100],
    '"': [0b01010, 0b01010, 0b01010, 0, 0, 0, 0],
    "#": [0b01010, 0b01010, 0b11111, 0b01010, 0b11111, 0b01010, 0b01010],
    "$": [0b00100, 0b01111, 0b10100, 0b01110, 0b00101, 0b11110, 0b00100],
    "%": [0b11001, 0b11010, 0b00010, 0b00100, 0b01000, 0b01011, 0b10011],
    "&": [0b01100, 0b10010, 0b10100, 0b01000, 0b10101, 0b10010, 0b01101],
    "'": [0b00100, 0b00100, 0b01000, 0, 0, 0, 0],
    "(": [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
    ")": [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
    "*": [0, 0b00100, 0b10101, 0b01110, 0b10101, 0b00100, 0],
    "+": [0, 0b00100, 0b00100, 0b01110, 0b00100, 0b00100, 0],
    ",": [0, 0, 0, 0, 0b00100, 0b00100, 0b01000],
    "-": [0, 0, 0, 0b01110, 0, 0, 0],
    ".": [0, 0, 0, 0, 0, 0, 0b00100],
    "/": [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
    "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
    "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
    "2": [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
    "3": [0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110],
    "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
    "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
    "6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
    "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
    "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
    "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
    ":": [0, 0b00100, 0, 0, 0, 0b00100, 0],
    ";": [0, 0b00100, 0, 0, 0b00100, 0b00100, 0b01000],
    "<": [0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010],
    "=": [0, 0, 0b11111, 0, 0b11111, 0, 0],
    ">": [0b01000, 0b00100, 0b00010, 0b00001, 0b00010, 0b00100, 0b01000],
    "?": [0b01110, 0b10001, 0b00001, 0b00110, 0b00100, 0, 0b00100],
    "@": [0b01110, 0b10001, 0b10111, 0b10101, 0b10110, 0b10000, 0b01110],
    "A": [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
    "B": [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
    "C": [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
    "D": [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
    "E": [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
    "F": [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
    "G": [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111],
    "H": [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
    "I": [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
    "J": [0b00111, 0b00010, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100],
    "K": [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
    "L": [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
    "M": [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
    "N": [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
    "O": [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
    "P": [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
    "Q": [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
    "R": [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
    "S": [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
    "T": [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
    "U": [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
    "V": [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
    "W": [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b10101, 0b01010],
    "X": [0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b01010, 0b10001],
    "Y": [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
    "Z": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
    "[": [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
    "\\": [0b10000, 0b10000, 0b01000, 0b00100, 0b00010, 0b00010, 0b00001],
    "]": [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
    "^": [0b00100, 0b01010, 0b10001, 0, 0, 0, 0],
    "_": [0, 0, 0, 0, 0, 0, 0b11111],
    "`": [0b01000, 0b00100, 0b00010, 0, 0, 0, 0],
    "a": [0, 0, 0b01110, 0b00001, 0b01111, 0b10001, 0b01111],
    "b": [0b10000, 0b10000, 0b10110, 0b11001, 0b10001, 0b10001, 0b11110],
    "c": [0, 0, 0b01110, 0b10000, 0b10000, 0b10001, 0b01110],
    "d": [0b00001, 0b00001, 0b01101, 0b10011, 0b10001, 0b10001, 0b01111],
    "e": [0, 0, 0b01110, 0b10001, 0b11111, 0b10000, 0b01110],
    "f": [0b00110, 0b01001, 0b01000, 0b11110, 0b01000, 0b01000, 0b01000],
    "g": [0, 0b01111, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110],
    "h": [0b10000, 0b10000, 0b10110, 0b11001, 0b10001, 0b10001, 0b10001],
    "i": [0b00100, 0, 0b01100, 0b00100, 0b00100, 0b00100, 0b01110],
    "j": [0b00010, 0, 0b00110, 0b00010, 0b00010, 0b10010, 0b01100],
    "k": [0b10000, 0b10000, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010],
    "l": [0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
    "m": [0, 0, 0b11010, 0b10101, 0b10101, 0b10101, 0b10101],
    "n": [0, 0, 0b10110, 0b11001, 0b10001, 0b10001, 0b10001],
    "o": [0, 0, 0b01110, 0b10001, 0b10001, 0b10001, 0b01110],
    "p": [0, 0, 0b11110, 0b10001, 0b11110, 0b10000, 0b10000],
    "q": [0, 0, 0b01101, 0b10011, 0b01111, 0b00001, 0b00001],
    "r": [0, 0, 0b10110, 0b11001, 0b10000, 0b10000, 0b10000],
    "s": [0, 0, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110],
    "t": [0b01000, 0b01000, 0b11100, 0b01000, 0b01000, 0b01001, 0b00110],
    "u": [0, 0, 0b10001, 0b10001, 0b10001, 0b10011, 0b01101],
    "v": [0, 0, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
    "w": [0, 0, 0b10001, 0b10101, 0b10101, 0b10101, 0b01010],
    "x": [0, 0, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001],
    "y": [0, 0, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110],
    "z": [0, 0, 0b11111, 0b00010, 0b00100, 0b01000, 0b11111],
    "{": [0b00010, 0b00100, 0b00100, 0b01000, 0b00100, 0b00100, 0b00010],
    "|": [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
    "}": [0b01000, 0b00100, 0b00100, 0b00010, 0b00100, 0b00100, 0b01000],
    "~": [0, 0, 0b01001, 0b10110, 0, 0, 0],
}

_JP_CHARS = 'ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをんゔゕゖァアィイゥウェエォオカガキギクグケゲコゴサザシジスズセゼソゾタダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポマミムメモャヤュユョヨラリルレロヮワヰヱヲンヴヵヶヷヸヹヺー・、。！？「」『』（）【】〜…：；％＠々〆〇一丁七万丈三上下不与且世丘丙両並中串丸丹主丼久乏乗乙九乞乱乳乾亀了予争事二互五井亜亡交享京亭人仁今介仏仕他付仙代令以仮仰仲件任企伎伏伐休会伝伯伴伸伺似但位低住佐体何余作佳併使例侍供依価侮侯侵侶便係促俊俗保信修俳俵俸俺倉個倍倒候借倣値倫倹偉偏停健側偵偶偽傍傑傘備催傲債傷傾僅働像僕僚僧儀億儒償優元兄充兆先光克免児党入全八公六共兵具典兼内円冊再冒冗写冠冥冬冶冷凄准凍凝凡処凶凸凹出刀刃分切刈刊刑列初判別利到制刷券刹刺刻則削前剖剛剝剣剤副剰割創劇力功加劣助努励労効劾勃勅勇勉動勘務勝募勢勤勧勲勾匂包化北匠匹区医匿十千升午半卑卒卓協南単博占印危即却卵卸厄厘厚原厳去参又及友双反収叔取受叙口古句叫召可台史右号司各合吉同名后吏吐向君吟否含吸吹呂呈呉告周呪味呼命和咲咽哀品員哲哺唄唆唇唐唯唱唾商問啓善喉喚喜喝喩喪喫営嗅嗣嘆嘱嘲器噴嚇囚四回因団困囲図固国圏園土圧在地坂均坊坑坪垂型垣埋城域執培基埼堀堂堅堆堕堤堪報場塀塁塊塑塔塗塚塞塡塩塾境墓増墜墨墳墾壁壇壊壌士壮声壱売変夏夕外多夜夢大天太夫央失奇奈奉奏契奔奥奨奪奮女奴好如妃妄妊妖妙妥妨妬妹妻姉始姓委姫姻姿威娘娠娯婆婚婦婿媒媛嫁嫉嫌嫡嬢子孔字存孝季孤学孫宅宇守安完宗官宙定宛宜宝実客宣室宮宰害宴宵家容宿寂寄密富寒寛寝察寡寧審寮寸寺対寿封専射将尉尊尋導小少尚就尺尻尼尽尾尿局居屈届屋展属層履屯山岐岡岩岬岳岸峠峡峰島崇崎崖崩嵐川州巡巣工左巧巨差己巻巾市布帆希帝帥師席帯帰帳常帽幅幕幣干平年幸幹幻幼幽幾庁広床序底店府度座庫庭庶康庸廃廉廊延廷建弁弄弊式弐弓弔引弟弥弦弧弱張強弾当彙形彩彫彰影役彼往征径待律後徐徒従得御復循微徳徴徹心必忌忍志忘忙応忠快念怒怖思怠急性怨怪恋恐恒恣恥恨恩恭息恵悔悟悠患悦悩悪悲悼情惑惜惧惨惰想愁愉意愚愛感慄慈態慌慎慕慢慣慨慮慰慶憂憎憤憧憩憬憲憶憾懇懐懲懸成我戒戚戦戯戴戸戻房所扇扉手才打払扱扶批承技抄把抑投抗折抜択披抱抵抹押抽担拉拍拐拒拓拘拙招拝拠拡括拭拳拶拷拾持指挑挙挟挨挫振挿捉捕捗捜捨据捻掃授掌排掘掛採探接控推措掲描提揚換握揮援揺損搬搭携搾摂摘摩摯撃撤撮撲擁操擦擬支改攻放政故敏救敗教敢散敬数整敵敷文斉斎斑斗料斜斤斥斬断新方施旅旋族旗既日旦旧旨早旬旺昆昇明易昔星映春昧昨昭是昼時晩普景晴晶暁暇暑暖暗暦暫暮暴曇曖曜曲更書曹曽替最月有服朕朗望朝期木未末本札朱朴机朽杉材村束条来杯東松板析枕林枚果枝枠枢枯架柄某染柔柱柳柵査柿栃栄栓校株核根格栽桁桃案桑桜桟梅梗梨械棄棋棒棚棟森棺椅植椎検業極楷楼楽概構様槽標模権横樹橋機欄欠次欧欲欺款歌歓止正武歩歯歳歴死殉殊残殖殴段殺殻殿毀母毎毒比毛氏民気水氷永氾汁求汎汗汚江池汰決汽沃沈沖沙没沢河沸油治沼沿況泉泊泌法泡波泣泥注泰泳洋洗洞津洪活派流浄浅浜浦浪浮浴海浸消涙涯液涼淑淡淫深混添清渇済渉渋渓減渡渦温測港湖湧湯湾湿満源準溝溶溺滅滋滑滝滞滴漁漂漆漏演漠漢漫漬漸潔潜潟潤潮潰澄激濁濃濫濯瀬火灯灰災炉炊炎炭点為烈無焦然焼煎煙照煩煮熊熟熱燃燥爆爪爵父爽片版牙牛牧物牲特犠犬犯状狂狙狩独狭猛猟猫献猶猿獄獣獲玄率玉王玩珍珠班現球理琴瑠璃璧環璽瓦瓶甘甚生産用田由甲申男町画界畏畑畔留畜畝略番異畳畿疎疑疫疲疾病症痕痘痛痢痩痴瘍療癒癖発登白百的皆皇皮皿盆益盗盛盟監盤目盲直相盾省眉看県真眠眺眼着睡督睦瞬瞭瞳矛矢知短矯石砂研砕砲破硝硫硬碁碑確磁磨礁礎示礼社祈祉祖祝神祥票祭禁禅禍福秀私秋科秒秘租秩称移程税稚種稲稼稽稿穀穂積穏穫穴究空突窃窒窓窟窮窯立竜章童端競竹笑笛符第筆等筋筒答策箇箋算管箱箸節範築篤簡簿籍籠米粉粋粒粗粘粛粧精糖糧糸系糾紀約紅紋納純紙級紛素紡索紫累細紳紹紺終組経結絞絡給統絵絶絹継続維綱網綻綿緊総緑緒線締編緩緯練緻縁縄縛縦縫縮績繁繊織繕繭繰缶罪置罰署罵罷羅羊美羞群羨義羽翁翌習翻翼老考者耐耕耗耳聖聞聴職肉肌肖肘肝股肢肥肩肪肯育肺胃胆背胎胞胴胸能脂脅脇脈脊脚脱脳腎腐腕腫腰腸腹腺膚膜膝膨膳臆臓臣臨自臭至致臼興舌舎舗舞舟航般舶舷船艇艦良色艶芋芝芯花芳芸芽苗苛若苦英茂茎茨茶草荒荘荷菊菌菓菜華萎落葉著葛葬蒸蓄蓋蔑蔵蔽薄薦薪薫薬藍藤藩藻虎虐虚虜虞虫虹蚊蚕蛇蛍蛮蜂蜜融血衆行術街衛衝衡衣表衰衷袋袖被裁裂装裏裕補裸製裾複褐褒襟襲西要覆覇見規視覚覧親観角解触言訂訃計討訓託記訟訪設許訳訴診証詐詔評詞詠詣試詩詮詰話該詳誇誉誌認誓誕誘語誠誤説読誰課調談請論諦諧諭諮諸諾謀謁謄謎謙講謝謡謹識譜警議譲護谷豆豊豚象豪貌貝貞負財貢貧貨販貪貫責貯貴買貸費貼貿賀賂賃賄資賊賓賛賜賞賠賢賦質賭購贈赤赦走赴起超越趣足距跡路跳践踊踏踪蹴躍身車軌軍軒軟転軸軽較載輝輩輪輸轄辛辞辣辱農辺込迅迎近返迫迭述迷追退送逃逆透逐逓途通逝速造連逮週進逸遂遅遇遊運遍過道達違遜遠遡遣適遭遮遵遷選遺避還那邦邪邸郊郎郡部郭郵郷都酌配酎酒酔酢酪酬酵酷酸醒醜醸采釈里重野量金釜針釣鈍鈴鉄鉛鉢鉱銀銃銅銘銭鋭鋳鋼錠錦錬錮錯録鍋鍛鍵鎌鎖鎮鏡鐘鑑長門閉開閑間関閣閥閲闇闘阜阪防阻附降限陛院陣除陥陪陰陳陵陶陸険陽隅隆隊階随隔隙際障隠隣隷隻雄雅集雇雌雑離難雨雪雰雲零雷電需震霊霜霧露青静非面革靴韓音韻響頂頃項順須預頑頒頓領頭頰頻頼題額顎顔顕願類顧風飛食飢飯飲飼飽飾餅養餌餓館首香馬駄駅駆駐駒騎騒験騰驚骨骸髄高髪鬱鬼魂魅魔魚鮮鯨鳥鳴鶏鶴鹿麓麗麦麺麻黄黒黙鼓鼻齢𠮟'
_JP_GLYPHS_B64 = (
    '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'
)

import base64 as _base64
import zlib as _zlib
_JP_GLYPHS = _zlib.decompress(_base64.b64decode(_JP_GLYPHS_B64))
_JP_INDEX = {ch: i for i, ch in enumerate(_JP_CHARS)}

_FONT_SCALE = 2
_CHAR_W = 6 * _FONT_SCALE
_CHAR_H = 8 * _FONT_SCALE


def _text_size(text):
    lines = str(text).split("\n")
    return (max(len(line) for line in lines) * _CHAR_W,
            len(lines) * _CHAR_H)


class _Raster:
    """BGRA フレームバッファへの描画。"""

    def __init__(self, width, height):
        self.width = width
        self.height = height
        self.buf = bytearray(width * height * 4)
        self._clip = (0, 0, width, height)

    def set_clip(self, x, y, w, h):
        """以降の描画を矩形内に制限する。旧 clip を返す（復元用）。"""
        old = self._clip
        x0, y0 = max(old[0], x), max(old[1], y)
        x1 = min(old[0] + old[2], x + w)
        y1 = min(old[1] + old[3], y + h)
        self._clip = (x0, y0, max(x1 - x0, 0), max(y1 - y0, 0))
        return old

    def restore_clip(self, clip):
        self._clip = clip

    def clear(self, color):
        r, g, b = color
        self.buf[:] = bytes((b, g, r, 255)) * (self.width * self.height)

    def pixel(self, x, y, color):
        cx, cy, cw, ch = self._clip
        if cx <= x < cx + cw and cy <= y < cy + ch and \
                0 <= x < self.width and 0 <= y < self.height:
            i = (y * self.width + x) * 4
            r, g, b = color
            self.buf[i:i + 4] = bytes((b, g, r, 255))

    def fill_rect(self, x, y, w, h, color):
        if color is None or w <= 0 or h <= 0:
            return
        r, g, b = color
        row = bytes((b, g, r, 255)) * w
        cx, cy, cw, ch = self._clip
        x0, x1 = max(0, cx, x), min(self.width, cx + cw, x + w)
        if x1 <= x0:
            return
        for yy in range(max(0, cy, y), min(self.height, cy + ch, y + h)):
            i = (yy * self.width + x0) * 4
            self.buf[i:i + (x1 - x0) * 4] = row[(x0 - x) * 4:(x1 - x) * 4]

    def rect_outline(self, x, y, w, h, color, width=1):
        for t in range(width):
            self.fill_rect(x + t, y + t, w - 2 * t, 1, color)
            self.fill_rect(x + t, y + h - 1 - t, w - 2 * t, 1, color)
            self.fill_rect(x + t, y + t, 1, h - 2 * t, color)
            self.fill_rect(x + w - 1 - t, y + t, 1, h - 2 * t, color)

    def line(self, x0, y0, x1, y1, color, width=1):
        dx, dy = abs(x1 - x0), -abs(y1 - y0)
        sx = 1 if x0 < x1 else -1
        sy = 1 if y0 < y1 else -1
        err = dx + dy
        half = width // 2
        while True:
            self.fill_rect(x0 - half, y0 - half, width, width, color)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 >= dy:
                err += dy
                x0 += sx
            if e2 <= dx:
                err += dx
                y0 += sy

    def oval(self, x, y, w, h, fill, outline, width=1):
        cx, cy = x + w / 2, y + h / 2
        rx, ry = max(w / 2, 0.5), max(h / 2, 0.5)
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                d = ((xx + 0.5 - cx) / rx) ** 2 + ((yy + 0.5 - cy) / ry) ** 2
                if d <= 1.0:
                    inner_rx = max(rx - width, 0.5)
                    inner_ry = max(ry - width, 0.5)
                    d_inner = ((xx + 0.5 - cx) / inner_rx) ** 2 + \
                        ((yy + 0.5 - cy) / inner_ry) ** 2
                    if outline is not None and d_inner > 1.0:
                        self.pixel(xx, yy, outline)
                    elif fill is not None:
                        self.pixel(xx, yy, fill)

    def text(self, x, y, text, color):
        cy = y
        for line in str(text).split("\n"):
            cx = x
            for ch in line:
                if "\uff01" <= ch <= "\uff5e":  # 全角英数記号 -> 半角
                    ch = chr(ord(ch) - 0xFEE0)
                elif ch == "\u3000":
                    ch = " "
                if ch in _FONT:
                    glyph = _FONT[ch]
                    for row_i, bits in enumerate(glyph):
                        for col in range(5):
                            if bits & (0x10 >> col):
                                self.fill_rect(
                                    cx + col * _FONT_SCALE,
                                    cy + row_i * _FONT_SCALE,
                                    _FONT_SCALE, _FONT_SCALE, color)
                elif ch in _JP_INDEX:
                    base = _JP_INDEX[ch] * 32
                    for row_i in range(16):
                        bits = (_JP_GLYPHS[base + row_i * 2] << 8) | \
                            _JP_GLYPHS[base + row_i * 2 + 1]
                        for col in range(12):
                            if bits & (0x800 >> col):
                                self.pixel(cx + col, cy + row_i, color)
                else:
                    # 未収録文字は豆腐（枠）で描く
                    self.rect_outline(cx + 1, cy + 1, 10, 14, color)
                cx += _CHAR_W
            cy += _CHAR_H

    def blit(self, x, y, width, height, rgba):
        """RGBA bytes を貼る（alpha 0 は透過）。"""
        for yy in range(height):
            ty = y + yy
            if ty < 0 or ty >= self.height:
                continue
            for xx in range(width):
                tx = x + xx
                if tx < 0 or tx >= self.width:
                    continue
                i = (yy * width + xx) * 4
                if rgba[i + 3] == 0:
                    continue
                self.pixel(tx, ty, (rgba[i], rgba[i + 1], rgba[i + 2]))

class Event:
    def __init__(self, widget=None, x=0, y=0, char="", keysym="",
                 num=0, type=None, delta=0):
        self.widget = widget
        self.x = x
        self.y = y
        self.x_root = x
        self.y_root = y
        self.char = char
        self.keysym = keysym
        self.num = num
        self.type = type
        self.delta = delta
        self.width = 0
        self.height = 0


class StringVar(_UnimplementedFallback):
    _unimplemented_methods = frozenset({
        'trace', 'trace_variable', 'trace_vdelete', 'trace_vinfo',
        'initialize',
    })

    def __init__(self, master=None, value=""):
        self._value = value
        self._traces = []

    def get(self):
        return self._value

    def set(self, value):
        self._value = value
        for cb in self._traces:
            cb()
        # textvariable/variable 経由の表示更新のため再描画を促す
        for root in list(globals().get("_ROOTS", [])):
            root._dirty = True

    def trace_add(self, mode, cb):
        self._traces.append(cb)


IntVar = StringVar
DoubleVar = StringVar
BooleanVar = StringVar


_default_root = None


class Widget(_UnimplementedFallback):
    # 実在するが未実装の Tk ウィジェットメソッド。呼び出すと警告
    # print して None を返す（_avfs_unimplemented 参照）。
    _unimplemented_methods = frozenset({
        'bind_all', 'bind_class', 'bindtags', 'clipboard_append',
        'clipboard_clear', 'clipboard_get', 'event_add',
        'event_delete', 'event_generate', 'event_info',
        'focus_displayof', 'focus_force', 'focus_get', 'focus_lastfor',
        'getboolean', 'getdouble', 'getint', 'grab_current', 'grab_status',
        'grid_bbox', 'grid_info',
        'grid_location', 'grid_remove', 'grid_size',
        'grid_slaves', 'image_names', 'image_types', 'lift', 'lower',
        'nametowidget', 'pack_info', 'pack_slaves',
        'place_info', 'place_slaves', 'register', 'selection_clear',
        'selection_get', 'selection_handle', 'selection_own',
        'selection_own_get', 'send', 'tkraise', 'wait_variable',
        'wait_visibility', 'winfo_atom', 'winfo_atomname', 'winfo_cells',
        'winfo_class', 'winfo_colormapfull', 'winfo_containing',
        'winfo_depth', 'winfo_fpixels', 'winfo_geometry', 'winfo_id',
        'winfo_interps', 'winfo_ismapped', 'winfo_manager', 'winfo_name',
        'winfo_parent', 'winfo_pathname', 'winfo_pixels', 'winfo_pointerx',
        'winfo_pointerxy', 'winfo_pointery', 'winfo_rgb', 'winfo_rootx',
        'winfo_rooty', 'winfo_screen', 'winfo_screencells',
        'winfo_screendepth', 'winfo_screenheight', 'winfo_screenmmheight',
        'winfo_screenmmwidth', 'winfo_screenwidth', 'winfo_server',
        'winfo_viewable', 'winfo_visual', 'winfo_visualid',
        'winfo_visualsavailable', 'winfo_vrootheight', 'winfo_vrootwidth',
        'winfo_vrootx', 'winfo_vrooty', 'winfo_x', 'winfo_y',
    })
    _is_window = False

    def __init__(self, master=None, **kw):
        # master 省略時はデフォルトルート（最初に作った Tk）に付く
        if master is None and not self._is_window:
            master = _default_root
        self.master = master
        self.children = []
        self.kw = dict(kw)
        self.x = self.y = 0
        self.width = int(kw.get("width", 0) or 0)
        self.height = int(kw.get("height", 0) or 0)
        self._layout = None  # ("pack"/"grid"/"place", options)
        # propagate: 子の要求サイズを自分の要求サイズへ伝播させるか。
        # pack / grid で独立（Tk 仕様）。False では width/height 指定を保つ。
        self._pack_propagate = True
        self._grid_propagate = True
        self._grid_col_conf = {}  # columnconfigure の weight/minsize
        self._grid_row_conf = {}
        self._bindings = {}
        self._destroyed = False
        # ルート以外でも _root() 経由の参照が落ちないよう既定値を持つ
        # （Tk 本体は自前で初期化し直す）。
        self._dirty = True
        self._focus = None
        self._timers = []
        self._next_timer_id = 1
        if master is not None:
            master.children.append(self)

    # --- 配置 ---
    def pack(self, **kw):
        self._layout = ("pack", kw)
        self._root()._relayout()
        return self

    def grid(self, **kw):
        self._layout = ("grid", kw)
        self._root()._relayout()
        return self

    def place(self, **kw):
        self._layout = ("place", kw)
        self._root()._relayout()
        return self

    def pack_forget(self):
        self._layout = None
        self._root()._relayout()

    grid_forget = pack_forget
    place_forget = pack_forget

    def _layout_configure(self, kind, kw):
        if self._layout is None or self._layout[0] != kind:
            self._layout = (kind, {})
        self._layout[1].update(kw)
        self._root()._relayout()
        return self

    def grid_configure(self, **kw):
        return self._layout_configure("grid", kw)

    def pack_configure(self, **kw):
        return self._layout_configure("pack", kw)

    def place_configure(self, **kw):
        return self._layout_configure("place", kw)

    grid_config = grid_configure
    pack_config = pack_configure
    place_config = place_configure

    def pack_propagate(self, flag=None):
        if flag is None:
            return self._pack_propagate
        self._pack_propagate = bool(flag)
        self._root()._relayout()

    def grid_propagate(self, flag=None):
        if flag is None:
            return self._grid_propagate
        self._grid_propagate = bool(flag)
        self._root()._relayout()

    def propagate(self, flag=None):
        # pack / grid 両方へ効く一括指定（取得は両方有効なときだけ True）
        if flag is None:
            return self._pack_propagate and self._grid_propagate
        self._pack_propagate = bool(flag)
        self._grid_propagate = bool(flag)
        self._root()._relayout()

    def _grid_axis_configure(self, conf, index, kw):
        if isinstance(index, (list, tuple)):
            for i in index:
                self._grid_axis_configure(conf, i, kw)
            return
        conf.setdefault(int(index), {}).update(kw)

    def columnconfigure(self, index, **kw):
        self._grid_axis_configure(self._grid_col_conf, index, kw)
        self._root()._relayout()

    def rowconfigure(self, index, **kw):
        self._grid_axis_configure(self._grid_row_conf, index, kw)
        self._root()._relayout()

    grid_columnconfigure = columnconfigure
    grid_rowconfigure = rowconfigure

    def winfo_children(self):
        return [c for c in self.children if not c._destroyed]

    def option_add(self, pattern, value, priority=None):
        root = self._root()
        options = getattr(root, "_options", None)
        if options is None:
            options = root._options = {}
        options[str(pattern)] = value

    def option_get(self, name, class_name=None):
        options = getattr(self._root(), "_options", {})
        return options.get(str(name), "")

    def option_clear(self):
        options = getattr(self._root(), "_options", None)
        if options is not None:
            options.clear()

    def _root(self):
        # Toplevel / 複数 Tk は各自が独立したウィンドウ＝ルート。
        # master 連鎖を辿ってもウィンドウ境界を越えない。
        w = self
        while not w._is_window and w.master is not None:
            w = w.master
        return w

    def _relayout(self):
        # ルート（Tk）以外が _root() になった場合の受け皿。
        self._dirty = True

    def winfo_toplevel(self):
        return self._root()

    def winfo_exists(self):
        return 0 if self._destroyed else 1

    def req_size(self):
        return (self.width or 80, self.height or 24)

    def configure(self, **kw):
        if not kw:
            return dict(self.kw)
        self.kw.update(kw)
        if "width" in kw:
            self.width = int(kw["width"] or 0)
        if "height" in kw:
            self.height = int(kw["height"] or 0)
        self._root()._relayout()
        # スクロール連携先が後付けされたら現在の fraction を即通知する
        notify = getattr(self, "_notify_scroll_all", None)
        if notify is not None and (
                "xscrollcommand" in kw or "yscrollcommand" in kw
                or "scrollregion" in kw):
            notify()

    config = configure

    def cget(self, key):
        return self.kw.get(key)

    def __getitem__(self, key):
        return self.kw.get(key)

    def __setitem__(self, key, value):
        self.configure(**{key: value})

    def bind(self, sequence, func, add=None):
        self._bindings.setdefault(sequence, []).append(func)
        return func

    def unbind(self, sequence):
        self._bindings.pop(sequence, None)

    def focus_set(self):
        self._root()._focus = self

    focus = focus_set

    def after(self, ms, func=None, *args):
        root = self._root()
        if func is None:
            time.sleep(ms / 1000.0)
            return None
        timer_id = root._next_timer_id
        root._next_timer_id += 1
        root._timers.append(
            (time.monotonic() + ms / 1000.0, timer_id,
             lambda: func(*args)))
        return timer_id

    def after_idle(self, func, *args):
        return self.after(0, func, *args)

    def after_cancel(self, timer_id):
        root = self._root()
        root._timers = [t for t in root._timers if t[1] != timer_id]

    def destroy(self):
        if self._destroyed:
            return
        root = self._root()
        for child in list(self.children):
            child.destroy()
        self._destroyed = True
        if self.master is not None and self in self.master.children:
            self.master.children.remove(self)
        if getattr(root, "_focus", None) is self:
            root._focus = None
        drag = getattr(root, "_drag_scrollbar", None)
        if drag is not None and drag[0] is self:
            root._drag_scrollbar = None
        drag = getattr(root, "_drag_scale", None)
        if drag is not None and drag[0] is self:
            root._drag_scale = None
        if root is not self:
            root._relayout()

    def winfo_width(self):
        return self.width

    def winfo_height(self):
        return self.height

    def winfo_reqwidth(self):
        return self.req_size()[0]

    def winfo_reqheight(self):
        return self.req_size()[1]

    def update(self):
        self._root().update()

    def update_idletasks(self):
        self._root().update_idletasks()

    def mainloop(self):
        self._root().mainloop()

    # --- 描画・イベント（サブクラスで上書き） ---
    def _draw(self, raster):
        bg = _parse_color(self.kw.get("bg", self.kw.get("background")),
                          (240, 240, 240))
        if bg is not None:
            raster.fill_rect(self.x, self.y, self.width, self.height, bg)
        for child in self.children:
            if child._layout is not None and not child._destroyed:
                child._draw(raster)

    def _hit(self, x, y):
        for child in reversed(self.children):
            if child._layout is None or child._destroyed:
                continue
            hit = child._hit(x, y)
            if hit is not None:
                return hit
        if self.x <= x < self.x + self.width and \
                self.y <= y < self.y + self.height:
            return self
        return None

    def _fire(self, sequence, event):
        result = None
        for func in self._bindings.get(sequence, []):
            result = func(event)
            if result == "break":
                break
        return result


class Frame(Widget):
    def req_size(self):
        # propagate 有効な配置方式の子があれば要求サイズは子駆動
        # （Tk 仕様。width/height 指定は無視される）。propagate(False)
        # では子に引きずられず width/height 指定を保つ。子が無い場合も
        # width/height 指定が要求サイズになる。
        # width/height は配置で上書きされるため kw から読む。
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        cw, ch = _children_req_size(self)
        return (cw or w, ch or h)


def _children_req_size(widget):
    width = height = 0
    # propagate(False) の配置方式の子は要求サイズへ伝播させない
    pack_children = [c for c in widget.children
                     if c._layout and c._layout[0] == "pack"
                     and not c._destroyed] \
        if getattr(widget, "_pack_propagate", True) else []
    for child in pack_children:
        cw, ch = child.req_size()
        padx = child._layout[1].get("padx", 0) * 2
        pady = child._layout[1].get("pady", 0) * 2
        if child._layout[1].get("side", TOP) in (LEFT, RIGHT):
            width += cw + padx
            height = max(height, ch + pady)
        else:
            width = max(width, cw + padx)
            height += ch + pady
    grid_children = [c for c in widget.children
                     if c._layout and c._layout[0] == "grid"
                     and not c._destroyed] \
        if getattr(widget, "_grid_propagate", True) else []
    if grid_children:
        col_w, row_h = {}, {}
        for child in grid_children:
            opts = child._layout[1]
            cw, ch = child.req_size()
            col, row = opts.get("column", 0), opts.get("row", 0)
            if opts.get("columnspan", 1) == 1:
                col_w[col] = max(col_w.get(col, 0),
                                 cw + opts.get("padx", 0) * 2
                                 + opts.get("ipadx", 0) * 2)
            if opts.get("rowspan", 1) == 1:
                row_h[row] = max(row_h.get(row, 0),
                                 ch + opts.get("pady", 0) * 2
                                 + opts.get("ipady", 0) * 2)
        for col, conf in widget._grid_col_conf.items():
            if conf.get("minsize"):
                col_w[col] = max(col_w.get(col, 0), int(conf["minsize"]))
        for row, conf in widget._grid_row_conf.items():
            if conf.get("minsize"):
                row_h[row] = max(row_h.get(row, 0), int(conf["minsize"]))
        width = max(width, sum(col_w.values()))
        height = max(height, sum(row_h.values()))
    return (width, height)


class Label(Widget):
    def req_size(self):
        image = self.kw.get("image")
        if image is not None:
            return (int(self.kw.get("width", 0)) or image.width(),
                    int(self.kw.get("height", 0)) or image.height())
        text = self._text()
        tw, th = _text_size(text) if text else (0, _CHAR_H)
        # Tk の width/height は文字数/行数
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        return (w * _CHAR_W + 8 if w else tw + 8,
                h * _CHAR_H + 6 if h else th + 6)

    def _text(self):
        var = self.kw.get("textvariable")
        if var is not None:
            return str(var.get())
        return str(self.kw.get("text", ""))

    def _draw(self, raster):
        super()._draw(raster)
        image = self.kw.get("image")
        if image is not None:
            raster.blit(self.x + (self.width - image.width()) // 2,
                        self.y + (self.height - image.height()) // 2,
                        image.width(), image.height(), image._rgba)
            return
        text = self._text()
        if text:
            tw, th = _text_size(text)
            fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                              (0, 0, 0))
            raster.text(self.x + (self.width - tw) // 2,
                        self.y + (self.height - th) // 2, text, fg)


class Button(Widget):
    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._pressed = False

    def req_size(self):
        tw, th = _text_size(str(self.kw.get("text", "")))
        # Tk の width/height は文字数/行数
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        return (w * _CHAR_W + 16 if w else tw + 16,
                h * _CHAR_H + 10 if h else th + 10)

    def _draw(self, raster):
        bg = _parse_color(
            self.kw.get("bg", self.kw.get("background")),
            (220, 220, 220) if self._pressed else (240, 240, 240))
        raster.fill_rect(self.x, self.y, self.width, self.height, bg)
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (120, 120, 120))
        text = str(self.kw.get("text", ""))
        if text:
            tw, th = _text_size(text)
            fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                              (0, 0, 0))
            raster.text(self.x + (self.width - tw) // 2,
                        self.y + (self.height - th) // 2, text, fg)
        for child in self.children:
            if child._layout is not None:
                child._draw(raster)

    def invoke(self):
        command = self.kw.get("command")
        if command is not None and self.kw.get("state") != DISABLED:
            return command()


class Entry(Widget):
    _unimplemented_methods = frozenset({
        'bbox', 'icursor', 'index', 'scan_dragto', 'scan_mark',
        'selection_adjust', 'selection_from', 'selection_present',
        'selection_range', 'selection_to', 'xview',
    })
    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._text = ""
        var = kw.get("textvariable")
        if var is not None:
            self._text = str(var.get())

    def req_size(self):
        # Tk の width は文字数（既定20文字相当）
        w = int(self.kw.get("width", 0) or 0)
        return (w * _CHAR_W + 8 if w else 20 * _CHAR_W + 8,
                _CHAR_H + 8)

    def get(self):
        var = self.kw.get("textvariable")
        if var is not None:
            self._text = str(var.get())
        return self._text

    def insert(self, index, string):
        self.get()
        if index in (END, "end"):
            self._text += str(string)
        else:
            i = int(index)
            self._text = self._text[:i] + str(string) + self._text[i:]
        self._sync_var()

    def delete(self, first, last=None):
        self.get()
        if last in (END, "end"):
            self._text = self._text[:int(first)]
        elif last is None:
            i = int(first)
            self._text = self._text[:i] + self._text[i + 1:]
        else:
            self._text = self._text[:int(first)] + self._text[int(last):]
        self._sync_var()

    def _sync_var(self):
        var = self.kw.get("textvariable")
        if var is not None:
            var.set(self._text)
        self._root()._dirty = True

    def _draw(self, raster):
        raster.fill_rect(self.x, self.y, self.width, self.height,
                         (255, 255, 255))
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (120, 120, 120))
        text = self.get()
        if self.kw.get("show"):
            text = str(self.kw["show"]) * len(text)
        fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                          (0, 0, 0))
        raster.text(self.x + 4, self.y + (self.height - _CHAR_H) // 2,
                    text, fg)
        if self._root()._focus is self:
            cx = self.x + 4 + len(text) * _CHAR_W
            raster.fill_rect(cx, self.y + 3, 2, self.height - 6, (0, 0, 0))


def _clamp(value, lo, hi):
    return lo if value < lo else hi if value > hi else value


def _view_fractions(offset, visible, total, origin=0.0):
    """表示範囲 [offset, offset+visible) を全体に対する (first, last) に。"""
    if total <= 0 or visible >= total:
        return (0.0, 1.0)
    first = _clamp((offset - origin) / total, 0.0, 1.0)
    last = _clamp((offset - origin + visible) / total, first, 1.0)
    return (first, last)


def _clamp_offset(offset, visible, total, origin=0.0):
    if total <= visible:
        return origin
    return _clamp(offset, origin, origin + total - visible)


def _parse_view_args(args):
    """xview/yview 引数を ('moveto', f) / ('scroll', n, what) / None に。"""
    if not args:
        return None
    if len(args) == 1 and isinstance(args[0], (int, float)):
        return ("moveto", float(args[0]))
    if args[0] == "moveto" and len(args) >= 2:
        return ("moveto", float(args[1]))
    if args[0] == "scroll" and len(args) >= 2:
        what = args[2] if len(args) >= 3 else "units"
        return ("scroll", int(args[1]), str(what))
    return None


class _Scrollable:
    """xscrollcommand/yscrollcommand への fraction 通知（共通部）。"""

    _notifying_scroll = False

    def _notify_scroll(self, axis):
        command = self.kw.get(axis + "scrollcommand")
        if command is None or self._notifying_scroll:
            return
        first, last = self.xview() if axis == "x" else self.yview()
        self._notifying_scroll = True
        try:
            command(first, last)
        finally:
            self._notifying_scroll = False

    def _notify_scroll_all(self):
        self._notify_scroll("x")
        self._notify_scroll("y")

    def xview_moveto(self, fraction):
        return self.xview("moveto", fraction)

    def xview_scroll(self, number, what):
        return self.xview("scroll", number, what)

    def yview_moveto(self, fraction):
        return self.yview("moveto", fraction)

    def yview_scroll(self, number, what):
        return self.yview("scroll", number, what)


class Scrollbar(Widget):
    """スクロールバー。command へ ('moveto', f) / ('scroll', n, what)。

    set(first, last) はつまみ位置だけを更新し command は呼ばない
    （連携先の xview/yview からの通知で無限ループにならないため）。
    """

    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._first = 0.0
        self._last = 1.0

    def _orient(self):
        return HORIZONTAL if str(self.kw.get("orient", VERTICAL)) \
            .startswith("h") else VERTICAL

    def req_size(self):
        if self._orient() == HORIZONTAL:
            return (int(self.kw.get("width", 0) or 0) or 100,
                    int(self.kw.get("height", 0) or 0) or 16)
        return (int(self.kw.get("width", 0) or 0) or 16,
                int(self.kw.get("height", 0) or 0) or 100)

    def set(self, first, last):
        first, last = float(first), float(last)
        first = _clamp(first, 0.0, 1.0)
        last = _clamp(last, first, 1.0)
        if (first, last) != (self._first, self._last):
            self._first, self._last = first, last
            self._root()._dirty = True

    def get(self):
        return (self._first, self._last)

    def fraction(self, x, y):
        # x, y は widget 相対座標（Tk 仕様）
        pos = (x + self.x) if self._orient() == HORIZONTAL else (y + self.y)
        start, length = self._trough()
        return _clamp((pos - start) / length, 0.0, 1.0)

    def identify(self, x, y):
        pos = (x + self.x) if self._orient() == HORIZONTAL else (y + self.y)
        start, length = self._trough()
        thumb_pos, thumb_len = self._thumb()
        if pos < start:
            return "arrow1"
        if pos >= start + length:
            return "arrow2"
        if pos < thumb_pos:
            return "trough1"
        if pos >= thumb_pos + thumb_len:
            return "trough2"
        return "thumb"

    def _arrow(self):
        length = self.width if self._orient() == HORIZONTAL else self.height
        return max(0, min(16, length // 3))

    def _trough(self):
        """矢印ボタンを除いた溝の (開始位置, 長さ)（主軸方向）。"""
        arrow = self._arrow()
        if self._orient() == HORIZONTAL:
            return (self.x + arrow, max(self.width - arrow * 2, 1))
        return (self.y + arrow, max(self.height - arrow * 2, 1))

    def _thumb(self):
        """つまみの (開始位置, 長さ)（主軸方向、絶対座標）。"""
        start, length = self._trough()
        span = self._last - self._first
        thumb_len = max(min(length, 12), int(round(span * length)))
        thumb_len = min(thumb_len, length)
        pos = start + int(round(self._first * length))
        pos = min(pos, start + length - thumb_len)
        return (pos, thumb_len)

    def _draw(self, raster):
        horizontal = self._orient() == HORIZONTAL
        raster.fill_rect(self.x, self.y, self.width, self.height,
                         (225, 225, 225))
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (140, 140, 140))
        arrow = self._arrow()
        # 矢印ボタン（両端）と三角
        for at_start in (True, False):
            if horizontal:
                bx = self.x if at_start else self.x + self.width - arrow
                by, bw, bh = self.y, arrow, self.height
            else:
                bx, bw = self.x, self.width
                by = self.y if at_start else self.y + self.height - arrow
                bh = arrow
            raster.fill_rect(bx, by, bw, bh, (240, 240, 240))
            raster.rect_outline(bx, by, bw, bh, (140, 140, 140))
            cx, cy = bx + bw // 2, by + bh // 2
            for i in range(4):
                if horizontal:
                    dx = -3 + i if at_start else 3 - i
                    raster.fill_rect(cx + dx, cy - i, 1, 2 * i + 1,
                                     (60, 60, 60))
                else:
                    dy = -3 + i if at_start else 3 - i
                    raster.fill_rect(cx - i, cy + dy, 2 * i + 1, 1,
                                     (60, 60, 60))
        pos, thumb_len = self._thumb()
        if horizontal:
            raster.fill_rect(pos, self.y + 1, thumb_len, self.height - 2,
                             (190, 190, 190))
            raster.rect_outline(pos, self.y + 1, thumb_len,
                                self.height - 2, (110, 110, 110))
        else:
            raster.fill_rect(self.x + 1, pos, self.width - 2, thumb_len,
                             (190, 190, 190))
            raster.rect_outline(self.x + 1, pos, self.width - 2,
                                thumb_len, (110, 110, 110))
        for child in self.children:
            if child._layout is not None and not child._destroyed:
                child._draw(raster)

    def _invoke(self, args, local_first=None):
        command = self.kw.get("command")
        before = self.get()
        if command is not None:
            command(*args)
        # command が set() し返さない場合（単体利用・記録用コールバック）
        # だけ、つまみをローカルに追従させる。連携時は相手の clamp 結果
        # が優先される。
        if self.get() == before and local_first is not None:
            span = before[1] - before[0]
            first = _clamp(local_first, 0.0, max(0.0, 1.0 - span))
            self.set(first, first + span)
        self._root()._dirty = True

    def _press(self, root, x, y):
        """クリック位置で矢印/溝/つまみを判定する。ドラッグ開始なら True。"""
        horizontal = self._orient() == HORIZONTAL
        pos = x if horizontal else y
        start, length = self._trough()
        thumb_pos, thumb_len = self._thumb()
        span = self._last - self._first
        if pos < start:
            self._invoke(("scroll", -1, "units"),
                         self._first - max(span / 10.0, 0.01))
        elif pos >= start + length:
            self._invoke(("scroll", 1, "units"),
                         self._first + max(span / 10.0, 0.01))
        elif pos < thumb_pos:
            self._invoke(("scroll", -1, "pages"), self._first - span)
        elif pos >= thumb_pos + thumb_len:
            self._invoke(("scroll", 1, "pages"), self._first + span)
        else:
            # つまみ内: 掴んだ位置と first の差を保持してドラッグ
            grab = (pos - start) / length - self._first
            root._drag_scrollbar = (self, grab)
            return True
        return False

    def _drag_to(self, grab, x, y):
        pos = x if self._orient() == HORIZONTAL else y
        start, length = self._trough()
        fraction = (pos - start) / length - grab
        self._invoke(("moveto", fraction), fraction)


class Canvas(_Scrollable, Widget):
    _unimplemented_methods = frozenset({
        'addtag', 'create_bitmap', 'create_window', 'dchars', 'dtag',
        'find_above', 'find_below', 'find_closest', 'find_enclosed',
        'find_overlapping', 'find_withtag', 'gettags', 'icursor',
        'index', 'insert', 'itemcget', 'postscript', 'scan_dragto',
        'scan_mark', 'scale', 'select_adjust', 'select_clear',
        'select_from', 'select_item', 'select_to', 'tag_bind',
        'tag_lower', 'tag_raise', 'tag_unbind', 'type',
    })
    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._items = {}  # id -> dict
        self._next_item_id = 1
        self._tags = {}
        # 表示左上が指すキャンバス座標（scrollregion 原点で初期化は
        # _region() 参照時に遅延 clamp する）
        self._xoffset = None
        self._yoffset = None

    def req_size(self):
        return (int(self.kw.get("width", 0) or 0) or 200,
                int(self.kw.get("height", 0) or 0) or 150)

    def _region(self):
        region = self.kw.get("scrollregion")
        if region:
            if isinstance(region, str):
                region = region.replace(",", " ").split()
            values = [float(v) for v in region]
            if len(values) == 4:
                return tuple(values)
        # scrollregion 未指定時はアイテム全体（と表示サイズ）から推定
        w, h = self.width or self.req_size()[0], \
            self.height or self.req_size()[1]
        box = self.bbox(ALL) if self._items else None
        if box is None:
            return (0.0, 0.0, float(w), float(h))
        return (min(0.0, float(box[0])), min(0.0, float(box[1])),
                max(float(w), float(box[2])),
                max(float(h), float(box[3])))

    def _offsets(self):
        x0, y0, x1, y1 = self._region()
        w = self.width or self.req_size()[0]
        h = self.height or self.req_size()[1]
        if self._xoffset is None:
            self._xoffset = x0
        if self._yoffset is None:
            self._yoffset = y0
        self._xoffset = _clamp_offset(self._xoffset, w, x1 - x0, x0)
        self._yoffset = _clamp_offset(self._yoffset, h, y1 - y0, y0)
        return self._xoffset, self._yoffset

    def _view(self, axis, args):
        x0, y0, x1, y1 = self._region()
        visible = (self.width or self.req_size()[0]) if axis == "x" \
            else (self.height or self.req_size()[1])
        origin, total = (x0, x1 - x0) if axis == "x" else (y0, y1 - y0)
        offset = self._offsets()[0 if axis == "x" else 1]
        parsed = _parse_view_args(args)
        if parsed is None:
            return _view_fractions(offset, visible, total, origin)
        if parsed[0] == "moveto":
            offset = origin + parsed[1] * total
        else:
            _, n, what = parsed
            if what == "pages":
                step = visible * 0.9
            else:
                increment = float(
                    self.kw.get(axis + "scrollincrement", 0) or 0)
                step = increment if increment > 0 else visible / 10.0
            offset += n * step
        offset = _clamp_offset(offset, visible, total, origin)
        if axis == "x":
            self._xoffset = offset
        else:
            self._yoffset = offset
        self._root()._dirty = True
        self._notify_scroll(axis)
        return None

    def xview(self, *args):
        return self._view("x", args)

    def yview(self, *args):
        return self._view("y", args)

    def canvasx(self, screenx, gridspacing=None):
        value = self._offsets()[0] + float(screenx)
        if gridspacing:
            value = round(value / gridspacing) * gridspacing
        return value

    def canvasy(self, screeny, gridspacing=None):
        value = self._offsets()[1] + float(screeny)
        if gridspacing:
            value = round(value / gridspacing) * gridspacing
        return value

    def _add_item(self, kind, coords, kw):
        item_id = self._next_item_id
        self._next_item_id += 1
        self._items[item_id] = {"kind": kind, "coords": list(coords),
                                "kw": dict(kw)}
        tags = kw.get("tags")
        if tags:
            if isinstance(tags, str):
                tags = (tags,)
            for tag in tags:
                self._tags.setdefault(tag, []).append(item_id)
        self._root()._dirty = True
        self._notify_scroll_all()
        return item_id

    def create_rectangle(self, x0, y0, x1, y1, **kw):
        return self._add_item("rectangle", (x0, y0, x1, y1), kw)

    def create_oval(self, x0, y0, x1, y1, **kw):
        return self._add_item("oval", (x0, y0, x1, y1), kw)

    def create_line(self, *coords, **kw):
        if len(coords) == 1:
            coords = coords[0]
        return self._add_item("line", coords, kw)

    def create_polygon(self, *coords, **kw):
        if len(coords) == 1:
            coords = coords[0]
        return self._add_item("polygon", coords, kw)

    def create_text(self, x, y, **kw):
        return self._add_item("text", (x, y), kw)

    def create_image(self, x, y, **kw):
        return self._add_item("image", (x, y), kw)

    def create_arc(self, x0, y0, x1, y1, **kw):
        return self._add_item("oval", (x0, y0, x1, y1), kw)

    def _resolve(self, item):
        if item == ALL:
            return list(self._items)
        if isinstance(item, str):
            return list(self._tags.get(item, []))
        return [item] if item in self._items else []

    def coords(self, item, *new_coords):
        ids = self._resolve(item)
        if not ids:
            return []
        if new_coords:
            if len(new_coords) == 1:
                new_coords = new_coords[0]
            self._items[ids[0]]["coords"] = list(new_coords)
            self._root()._dirty = True
            self._notify_scroll_all()
            return None
        return list(self._items[ids[0]]["coords"])

    def delete(self, *items):
        for item in items:
            for item_id in self._resolve(item):
                self._items.pop(item_id, None)
        self._root()._dirty = True
        self._notify_scroll_all()

    def itemconfig(self, item, **kw):
        for item_id in self._resolve(item):
            self._items[item_id]["kw"].update(kw)
        self._root()._dirty = True

    itemconfigure = itemconfig

    def move(self, item, dx, dy):
        for item_id in self._resolve(item):
            coords = self._items[item_id]["coords"]
            self._items[item_id]["coords"] = [
                c + (dx if i % 2 == 0 else dy)
                for i, c in enumerate(coords)]
        self._root()._dirty = True
        self._notify_scroll_all()

    def bbox(self, item):
        ids = self._resolve(item)
        if not ids:
            return None
        xs, ys = [], []
        for item_id in ids:
            coords = self._items[item_id]["coords"]
            xs += coords[0::2]
            ys += coords[1::2]
        return (min(xs), min(ys), max(xs), max(ys))

    def find_all(self):
        return tuple(self._items)

    def _draw(self, raster):
        bg = _parse_color(self.kw.get("bg", self.kw.get("background")),
                          (255, 255, 255))
        raster.fill_rect(self.x, self.y, self.width, self.height, bg)
        xoffset, yoffset = self._offsets()
        ox, oy = self.x - int(round(xoffset)), \
            self.y - int(round(yoffset))
        clip = raster.set_clip(self.x, self.y, self.width, self.height)
        for item in self._items.values():
            kind, coords, kw = item["kind"], item["coords"], item["kw"]
            fill = _parse_color(kw.get("fill"), (0, 0, 0))
            outline = _parse_color(kw.get("outline"), (0, 0, 0))
            width = int(kw.get("width", 1))
            if kind == "rectangle":
                x0, y0, x1, y1 = [int(c) for c in coords]
                if fill is not None:
                    raster.fill_rect(ox + x0, oy + y0, x1 - x0, y1 - y0,
                                     fill)
                if outline is not None:
                    raster.rect_outline(ox + x0, oy + y0, x1 - x0,
                                        y1 - y0, outline, width)
            elif kind == "oval":
                x0, y0, x1, y1 = [int(c) for c in coords]
                raster.oval(ox + x0, oy + y0, x1 - x0, y1 - y0,
                            fill, outline, width)
            elif kind in ("line", "polygon"):
                color = fill if kind == "line" else outline
                points = [(ox + int(coords[i]), oy + int(coords[i + 1]))
                          for i in range(0, len(coords) - 1, 2)]
                if kind == "polygon" and fill is not None and points:
                    xs = [p[0] for p in points]
                    ys = [p[1] for p in points]
                    # 簡易塗り: bbox を走査して偶奇判定
                    for yy in range(max(min(ys), self.y),
                                    min(max(ys), self.y + self.height)):
                        for xx in range(max(min(xs), self.x),
                                        min(max(xs),
                                            self.x + self.width)):
                            inside = False
                            j = len(points) - 1
                            for i in range(len(points)):
                                xi, yi = points[i]
                                xj, yj = points[j]
                                if (yi > yy) != (yj > yy) and \
                                        xx < (xj - xi) * (yy - yi) / \
                                        (yj - yi) + xi:
                                    inside = not inside
                                j = i
                            if inside:
                                raster.pixel(xx, yy, fill)
                    points = points + [points[0]]
                for i in range(len(points) - 1):
                    if color is not None:
                        raster.line(points[i][0], points[i][1],
                                    points[i + 1][0], points[i + 1][1],
                                    color, width)
            elif kind == "image":
                image = kw.get("image")
                if image is not None:
                    anchor = kw.get("anchor", CENTER)
                    ix, iy = ox + int(coords[0]), oy + int(coords[1])
                    if anchor == CENTER:
                        ix -= image.width() // 2
                        iy -= image.height() // 2
                    elif anchor in (E, NE, SE):
                        ix -= image.width()
                    if anchor in (S, SE, SW):
                        iy -= image.height()
                    elif anchor in (W, E, CENTER):
                        iy -= image.height() // 2
                    raster.blit(ix, iy, image.width(), image.height(),
                                image._rgba)
            elif kind == "text":
                text = str(kw.get("text", ""))
                tw, th = _text_size(text)
                anchor = kw.get("anchor", CENTER)
                tx, ty = ox + int(coords[0]), oy + int(coords[1])
                if anchor == CENTER:
                    tx -= tw // 2
                    ty -= th // 2
                elif anchor in (W, NW, SW):
                    pass
                elif anchor in (E, NE, SE):
                    tx -= tw
                if anchor in (N, NE, NW):
                    pass
                elif anchor in (S, SE, SW):
                    ty -= th
                elif anchor in (W, E, CENTER):
                    ty -= th // 2
                raster.text(tx, ty, text, fill or (0, 0, 0))
        raster.restore_clip(clip)
        for child in self.children:
            if child._layout is not None and not child._destroyed:
                child._draw(raster)


# 生きているウィンドウ（Tk / Toplevel）の一覧。イベントループと
# イベント配送は全ルートで共有し、win id で配送先を決める。
_ROOTS = []
_LOOP_RUNNING = False


def _alive_roots():
    return [r for r in _ROOTS if not r._destroyed_root]


class Tk(Widget):
    _unimplemented_methods = frozenset({
        'bell', 'iconbitmap', 'iconname', 'iconphoto',
        'iconposition', 'iconwindow', 'overrideredirect', 'state',
        'wm_aspect', 'wm_attributes', 'wm_client',
        'wm_colormapwindows', 'wm_command', 'wm_deiconify',
        'wm_focusmodel', 'wm_forget', 'wm_frame', 'wm_geometry',
        'wm_grid', 'wm_group', 'wm_iconbitmap', 'wm_iconify',
        'wm_iconmask', 'wm_iconname', 'wm_iconphoto',
        'wm_iconposition', 'wm_iconwindow', 'wm_manage', 'wm_maxsize',
        'wm_minsize', 'wm_overrideredirect', 'wm_positionfrom',
        'wm_protocol', 'wm_resizable', 'wm_sizefrom', 'wm_state',
        'wm_title', 'wm_transient', 'wm_withdraw',
    })
    """ルートウィンドウ。複数作ると各々独立した surface になる。"""

    _is_window = True

    def __init__(self, master=None, **kw):
        if not isinstance(master, Widget):
            master = None
        super().__init__(None, **kw)
        global _default_root
        if _default_root is None or _default_root._destroyed:
            _default_root = self
        # master は親子関係の記録だけに使い、親の children には入れない
        # （別 surface なので親のレイアウト/描画/ヒット対象ではない）。
        self.master = master
        self.width = int(kw.get("width", 0) or 0) or 400
        self.height = int(kw.get("height", 0) or 0) or 300
        self._title = str(kw.get("title", "tk"))
        self._win_id = None
        self._dirty = True
        self._focus = None
        self._timers = []
        self._next_timer_id = 1
        self._running = False
        self._quit = False
        self._destroyed_root = False
        self._close_handler = None
        self._geometry_set = False
        self._menu = None
        # 開いているメニューの経路: [バー項目, ドロップダウン内項目, ...]
        self._menu_path = []
        self._menu_open = None  # _menu_path[0] の互換ミラー
        self._drag_scrollbar = None  # (Scrollbar, grab_fraction)
        self._drag_scale = None  # (Scale, grab_offset_px)
        self._pressed_button = None
        self._pointer = (0, 0)
        self._withdrawn = False
        if self not in _ROOTS:
            _ROOTS.append(self)

    def title(self, text=None):
        if text is None:
            return self._title
        self._title = str(text)
        if self._win_id is not None:
            _disp.set_title(self._win_id, self._title)

    def geometry(self, spec=None):
        if spec is None:
            return f"{self.width}x{self.height}+0+0"
        size = str(spec).split("+")[0].split("-")[0]
        if "x" in size:
            w, h = size.split("x")
            self.width, self.height = int(w), int(h)
            self._geometry_set = True
            if self._win_id is not None:
                _disp.resize_window(self._win_id, self.width, self.height)
            self._relayout()

    def protocol(self, name, func):
        if name == "WM_DELETE_WINDOW":
            self._close_handler = func

    def resizable(self, width=None, height=None):
        pass

    def minsize(self, width=None, height=None):
        pass

    def maxsize(self, width=None, height=None):
        pass

    def transient(self, master=None):
        if isinstance(master, Widget):
            self.master = master

    def attributes(self, *args, **kw):
        pass

    def lift(self, aboveThis=None):
        pass

    lower = lift

    def withdraw(self):
        self._withdrawn = True
        if self._win_id is not None:
            _disp.destroy_window(self._win_id)
            self._win_id = None

    def deiconify(self):
        self._withdrawn = False
        self._ensure_window()
        self._dirty = True

    iconify = withdraw

    def grab_set(self):
        pass

    def grab_release(self):
        pass

    def _set_menu_path(self, path):
        self._menu_path = list(path)
        self._menu_open = self._menu_path[0] if self._menu_path else None
        self._dirty = True

    def _ensure_window(self):
        if self._win_id is not None or self._destroyed_root \
                or self._withdrawn:
            return
        if not self._geometry_set:
            cw, ch = _children_req_size(self)
            if cw:
                self.width = max(cw, 1)
            if ch:
                self.height = max(ch, 1)
        self._win_id = _disp.create_window(
            self.width, self.height, self._title)
        self._relayout()
        self._dirty = True

    def configure(self, **kw):
        if "menu" in kw:
            self._menu = kw.pop("menu")
            self._set_menu_path([])
            self._dirty = True
        if kw:
            # Widget.configure は _root()._relayout() を呼ぶ（自分自身）
            Widget.configure(self, **kw)
        else:
            self._relayout()

    config = configure

    def _menubar_h(self):
        return 22 if self._menu is not None else 0

    def _relayout(self):
        if self._destroyed_root:
            return
        mh = self._menubar_h()
        self._layout_children(self, 0, mh, self.width,
                              max(self.height - mh, 0))
        self._dirty = True
        # サイズ確定で表示 fraction が変わるスクロール連携先へ通知
        stack = list(self.children)
        while stack:
            widget = stack.pop()
            stack.extend(widget.children)
            notify = getattr(widget, "_notify_scroll_all", None)
            if notify is not None and (
                    widget.kw.get("xscrollcommand") is not None
                    or widget.kw.get("yscrollcommand") is not None):
                notify()

    def _layout_children(self, parent, x, y, width, height):
        pack = [c for c in parent.children
                if c._layout and c._layout[0] == "pack" and not c._destroyed]
        grid = [c for c in parent.children
                if c._layout and c._layout[0] == "grid" and not c._destroyed]
        place = [c for c in parent.children
                 if c._layout and c._layout[0] == "place" and not c._destroyed]
        # pack: 残り領域から side 順に切り取る。
        # expand は非 expand 分を差し引いた残りを分け合う。
        rx, ry, rw, rh = x, y, width, height
        fixed_h = sum(c.req_size()[1] + c._layout[1].get("pady", 0) * 2
                      for c in pack
                      if not c._layout[1].get("expand")
                      and c._layout[1].get("side", TOP) in (TOP, BOTTOM))
        fixed_w = sum(c.req_size()[0] + c._layout[1].get("padx", 0) * 2
                      for c in pack
                      if not c._layout[1].get("expand")
                      and c._layout[1].get("side", TOP) in (LEFT, RIGHT))
        expand_v = [c for c in pack if c._layout[1].get("expand")
                    and c._layout[1].get("side", TOP) in (TOP, BOTTOM)]
        expand_h = [c for c in pack if c._layout[1].get("expand")
                    and c._layout[1].get("side", TOP) in (LEFT, RIGHT)]
        for child in pack:
            opts = child._layout[1]
            cw, ch = child.req_size()
            padx, pady = opts.get("padx", 0), opts.get("pady", 0)
            side = opts.get("side", TOP)
            fill = opts.get("fill", NONE)
            expand = opts.get("expand", False)
            if side in (TOP, BOTTOM):
                cell_h = ch + pady * 2
                if expand:
                    cell_h = max(cell_h,
                                 (height - fixed_h) // max(len(expand_v), 1))
                cell_y = ry if side == TOP else ry + rh - cell_h
                child.width = rw - padx * 2 if fill in (X, BOTH) else \
                    min(cw, rw - padx * 2)
                child.height = cell_h - pady * 2 if fill in (Y, BOTH) \
                    else ch
                child.x = rx + padx + \
                    (rw - padx * 2 - child.width) // 2 \
                    if fill not in (X, BOTH) else rx + padx
                child.y = cell_y + pady
                if side == TOP:
                    ry += cell_h
                rh -= cell_h
            else:
                cell_w = cw + padx * 2
                if expand:
                    cell_w = max(cell_w,
                                 (width - fixed_w) // max(len(expand_h), 1))
                cell_x = rx if side == LEFT else rx + rw - cell_w
                child.height = rh - pady * 2 if fill in (Y, BOTH) else \
                    min(ch, rh - pady * 2)
                child.width = cell_w - padx * 2 if fill in (X, BOTH) \
                    else cw
                child.y = ry + pady + \
                    (rh - pady * 2 - child.height) // 2 \
                    if fill not in (Y, BOTH) else ry + pady
                child.x = cell_x + padx
                if side == LEFT:
                    rx += cell_w
                rw -= cell_w
            self._layout_children(child, child.x, child.y,
                                  child.width, child.height)
        # grid: 行/列の最大要求サイズでセルを作る
        if grid:
            col_w, row_h = {}, {}
            for child in grid:
                opts = child._layout[1]
                cw, ch = child.req_size()
                col, row = opts.get("column", 0), opts.get("row", 0)
                colspan = opts.get("columnspan", 1)
                rowspan = opts.get("rowspan", 1)
                if colspan == 1:
                    col_w[col] = max(col_w.get(col, 0),
                                     cw + opts.get("padx", 0) * 2)
                if rowspan == 1:
                    row_h[row] = max(row_h.get(row, 0),
                                     ch + opts.get("pady", 0) * 2)
            # columnconfigure/rowconfigure の minsize と weight 配分
            for col, conf in parent._grid_col_conf.items():
                if conf.get("minsize"):
                    col_w[col] = max(col_w.get(col, 0),
                                     int(conf["minsize"]))
            for row, conf in parent._grid_row_conf.items():
                if conf.get("minsize"):
                    row_h[row] = max(row_h.get(row, 0),
                                     int(conf["minsize"]))
            extra_w = width - sum(col_w.values())
            total_weight = sum(
                max(parent._grid_col_conf.get(c, {}).get("weight", 0), 0)
                for c in col_w)
            if extra_w > 0 and total_weight > 0:
                for col in col_w:
                    weight = max(parent._grid_col_conf.get(col, {})
                                 .get("weight", 0), 0)
                    col_w[col] += extra_w * weight // total_weight
            extra_h = height - sum(row_h.values())
            total_weight = sum(
                max(parent._grid_row_conf.get(r, {}).get("weight", 0), 0)
                for r in row_h)
            if extra_h > 0 and total_weight > 0:
                for row in row_h:
                    weight = max(parent._grid_row_conf.get(row, {})
                                 .get("weight", 0), 0)
                    row_h[row] += extra_h * weight // total_weight
            col_x, acc = {}, x
            for col in sorted(col_w):
                col_x[col] = acc
                acc += col_w[col]
            row_y, acc = {}, y
            for row in sorted(row_h):
                row_y[row] = acc
                acc += row_h[row]
            for child in grid:
                opts = child._layout[1]
                col, row = opts.get("column", 0), opts.get("row", 0)
                cw, ch = child.req_size()
                cell_w = sum(col_w.get(col + i, 0)
                             for i in range(opts.get("columnspan", 1)))
                cell_h = sum(row_h.get(row + i, 0)
                             for i in range(opts.get("rowspan", 1)))
                sticky = opts.get("sticky", "")
                child.width = cell_w - opts.get("padx", 0) * 2 \
                    if "e" in sticky and "w" in sticky else cw
                child.height = cell_h - opts.get("pady", 0) * 2 \
                    if "n" in sticky and "s" in sticky else ch
                slack_x = cell_w - opts.get("padx", 0) * 2 - child.width
                if "w" in sticky and "e" not in sticky:
                    slack_x = 0
                elif "e" in sticky and "w" not in sticky:
                    pass
                else:
                    slack_x //= 2
                slack_y = cell_h - opts.get("pady", 0) * 2 - child.height
                if "n" in sticky and "s" not in sticky:
                    slack_y = 0
                elif "s" in sticky and "n" not in sticky:
                    pass
                else:
                    slack_y //= 2
                child.x = col_x.get(col, x) + opts.get("padx", 0) + slack_x
                child.y = row_y.get(row, y) + opts.get("pady", 0) + slack_y
                self._layout_children(child, child.x, child.y,
                                      child.width, child.height)
        for child in place:
            opts = child._layout[1]
            cw, ch = child.req_size()
            child.width = int(opts.get("width", cw))
            child.height = int(opts.get("height", ch))
            child.x = x + int(opts.get("x", 0) + opts.get("relx", 0) * width)
            child.y = y + int(opts.get("y", 0) + opts.get("rely", 0) * height)
            self._layout_children(child, child.x, child.y,
                                  child.width, child.height)

    def _render(self):
        if self._win_id is None or not self._dirty \
                or self._destroyed_root:
            return
        raster = _Raster(self.width, self.height)
        bg = _parse_color(self.kw.get("bg", self.kw.get("background")),
                          (240, 240, 240))
        raster.clear(bg or (240, 240, 240))
        for child in self.children:
            if child._layout is not None and not child._destroyed:
                child._draw(raster)
        if self._menu is not None:
            self._menu._draw_bar(raster, self.width, self._menu_path)
        _disp.draw_window(self._win_id, raster.buf)
        self._dirty = False

    def _dispatch(self, ev):
        kind = ev.get("type")
        if kind == "close":
            if self._close_handler is not None:
                self._close_handler()
            else:
                self.destroy()
            return
        if kind == "configure":
            self.width = int(ev["width"])
            self.height = int(ev["height"])
            self._geometry_set = True
            if self._win_id is not None:
                # ブリッジ側バッファ寸法を描画寸法に合わせる
                _disp.resize_window(self._win_id, self.width, self.height)
            self._relayout()
            event = Event(self, type="Configure")
            event.width, event.height = self.width, self.height
            self._fire("<Configure>", event)
            return
        if kind in ("pointer-enter", "motion", "button", "axis"):
            if "x" in ev and "y" in ev:
                self._pointer = (int(ev["x"]), int(ev["y"]))
        if kind == "button":
            x, y = int(ev.get("x", 0)), int(ev.get("y", 0))
            if self._menu is not None and ev.get("state") == 1:
                if self._menu._click(self, x, y):
                    self._dirty = True
                    return
            target = self._hit(x, y) or self
            num = {0x110: 1, 0x112: 2, 0x111: 3}.get(ev.get("button"), 1)
            event = Event(target, x - target.x, y - target.y, num=num,
                          type="ButtonPress" if ev.get("state")
                          else "ButtonRelease")
            event.x_root, event.y_root = x, y
            if ev.get("state") == 1:
                self._focus = target
                if isinstance(target, Button):
                    target._pressed = True
                    self._pressed_button = target
                    self._dirty = True
                if num == 1 and isinstance(target, Scrollbar):
                    target._press(self, x, y)
                if num == 1 and isinstance(target, Scale):
                    target._press(self, x, y)
                if num == 1 and isinstance(target, Listbox):
                    target._click_select(x, y)
                target._fire(f"<Button-{num}>", event)
                target._fire("<ButtonPress>", event)
                if target is not self:
                    self._fire(f"<Button-{num}>", event)
            else:
                self._drag_scrollbar = None
                drag_scale = getattr(self, "_drag_scale", None)
                if drag_scale is not None:
                    drag_scale[0]._dragging = False
                    self._drag_scale = None
                    self._dirty = True
                pressed = self._pressed_button
                self._pressed_button = None
                if pressed is not None:
                    pressed._pressed = False
                    self._dirty = True
                    if pressed is target:
                        pressed.invoke()
                target._fire(f"<ButtonRelease-{num}>", event)
                target._fire("<ButtonRelease>", event)
        elif kind == "motion":
            x, y = int(ev.get("x", 0)), int(ev.get("y", 0))
            if self._menu is not None and self._menu_path:
                if self._menu._hover(self, x, y):
                    self._dirty = True
            if self._drag_scrollbar is not None:
                scrollbar, grab = self._drag_scrollbar
                if not scrollbar._destroyed:
                    scrollbar._drag_to(grab, x, y)
                target = scrollbar
            elif getattr(self, "_drag_scale", None) is not None:
                scale, grab = self._drag_scale
                if not scale._destroyed:
                    scale._drag_to(grab, x, y)
                target = scale
            else:
                target = self._hit(x, y) or self
            event = Event(target, x - target.x, y - target.y,
                          type="Motion")
            event.x_root, event.y_root = x, y
            target._fire("<Motion>", event)
        elif kind == "axis":
            self._dispatch_axis(ev)
        elif kind == "key" and ev.get("state") == 1:
            keysym, char = _disp.decode_key(
                ev["key"], ev.get("modifiers", 0))
            target = self._focus or self
            if target._destroyed:
                target = self
            event = Event(target, char=char or "", keysym=keysym,
                          type="KeyPress")
            handled = False
            if isinstance(target, Entry):
                if keysym == "BackSpace":
                    if isinstance(target, Text):
                        target.delete("end-1c", "end")
                    else:
                        target.delete(max(0, len(target.get()) - 1))
                    handled = True
                elif keysym == "Return":
                    if isinstance(target, Text):
                        target.insert(END, "\n")
                        handled = True
                elif char and char >= " ":
                    target.insert(END, char)
                    handled = True
                if handled:
                    self._dirty = True
            if not handled and isinstance(target, Scale):
                if target._key_adjust(keysym):
                    handled = True
                    self._dirty = True
            if not handled and hasattr(target, "_key_scroll"):
                if target._key_scroll(keysym):
                    self._dirty = True
            target._fire("<Key>", event)
            target._fire("<KeyPress>", event)
            if keysym:
                target._fire(f"<KeyPress-{keysym}>", event)
                target._fire(f"<{keysym}>", event)
            if target is not self:
                self._fire("<Key>", event)
                self._fire("<KeyPress>", event)
                if keysym:
                    self._fire(f"<KeyPress-{keysym}>", event)
                    self._fire(f"<{keysym}>", event)

    def _dispatch_axis(self, ev):
        """ホイール（axis 0=縦/1=横、value 正=下/右）を対象へ配送。"""
        x = int(ev.get("x", self._pointer[0]))
        y = int(ev.get("y", self._pointer[1]))
        value = float(ev.get("value", 0))
        if value == 0:
            return
        # ブラウザ deltaY 100 程度/ノッチ → 3 units（Tk の慣習）
        import math
        steps = int(math.ceil(abs(value) / 40.0))
        if value < 0:
            steps = -steps
        target = self._hit(x, y) or self
        event = Event(target, x - target.x, y - target.y,
                      type="MouseWheel", delta=-steps * 120)
        event.x_root, event.y_root = x, y
        if target._fire("<MouseWheel>", event) == "break":
            return
        # 対象から親へ辿って最初のスクロール可能なウィジェットへ
        widget = target
        while widget is not None and not widget._is_window:
            if isinstance(widget, Scale):
                step = widget._resolution() or 1
                direction = 1 if widget._to() >= widget._from() else -1
                widget._set_value(
                    widget._value - steps * step * direction, notify=True)
                return
            if isinstance(widget, Scrollbar):
                widget._invoke(("scroll", steps, "units"),
                               widget._first + steps *
                               max((widget._last - widget._first) / 10.0,
                                   0.01))
                return
            if isinstance(widget, _Scrollable):
                if int(ev.get("axis", 0)) == 1:
                    widget.xview("scroll", steps, "units")
                else:
                    widget.yview("scroll", steps, "units")
                return
            widget = widget.master

    def _pump_once(self, timeout_ms):
        _pump_all(timeout_ms)

    def update(self):
        _pump_all(0)

    def update_idletasks(self):
        for root in _alive_roots():
            root._ensure_window()
            root._render()

    def mainloop(self):
        """全ルート共有ループ。最後のルートが閉じるか quit() で戻る。"""
        global _LOOP_RUNNING
        for root in _alive_roots():
            root._quit = False
            root._ensure_window()
            root._render()
        if not _alive_roots():
            return
        self._running = True
        _LOOP_RUNNING = True
        try:
            while _alive_roots() and not any(
                    r._quit for r in _alive_roots()):
                _pump_all(-1)
        finally:
            self._running = False
            if not _alive_roots() or any(
                    r._quit for r in _alive_roots()):
                _LOOP_RUNNING = False

    def wait_window(self, window=None):
        target = window if window is not None else self
        while not target._destroyed_root and _alive_roots() and not any(
                r._quit for r in _alive_roots()):
            _pump_all(-1)

    def quit(self):
        self._quit = True

    def destroy(self):
        if self._destroyed_root:
            return
        # 自分を master とする Toplevel 等の子ウィンドウを先に閉じる
        for root in list(_ROOTS):
            if root is self or root._destroyed_root:
                continue
            ancestor = root.master
            while ancestor is not None:
                if ancestor is self:
                    root.destroy()
                    break
                ancestor = ancestor.master \
                    if not ancestor._is_window else None
        self._destroyed_root = True
        self._destroyed = True
        self._running = False
        self._set_menu_path([])
        self._drag_scrollbar = None
        self._drag_scale = None
        self._pressed_button = None
        self._focus = None
        if self in _ROOTS:
            _ROOTS.remove(self)
        for child in list(self.children):
            child.destroy()
        self.children = []
        if self._win_id is not None:
            _disp.destroy_window(self._win_id)
            self._win_id = None


def _pump_all(timeout_ms):
    """全ルート分のイベント・タイマ・描画を 1 回分進める。"""
    roots = _alive_roots()
    for root in roots:
        root._ensure_window()
    timers = [t for root in roots for t in root._timers]
    if timers:
        next_due = min(t[0] for t in timers)
        remain = max(0, math.ceil((next_due - time.monotonic()) * 1000))
        timeout_ms = remain if timeout_ms < 0 else min(timeout_ms, remain)
    if any(root._win_id is not None for root in roots):
        events = _disp.poll_events(timeout_ms)
    elif timeout_ms > 0:
        time.sleep(min(timeout_ms, 50) / 1000.0)
        events = []
    else:
        events = []
    for ev in events:
        win = ev.get("win")
        if win is not None:
            root = next((r for r in _alive_roots()
                         if r._win_id == win), None)
            if root is None:
                continue  # 既に閉じたウィンドウ宛て
        else:
            root = next((r for r in _alive_roots()
                         if r._win_id is not None), None)
            if root is None:
                continue
        root._dispatch(ev)
    now = time.monotonic()
    due = []
    for root in _alive_roots():
        due.extend(t for t in root._timers if t[0] <= now)
        root._timers = [t for t in root._timers if t[0] > now]
    for _, _, func in sorted(due, key=lambda t: t[0]):
        func()
    # コールバック中に作られた Toplevel / 新ルートも同じ周回で表示する
    for root in _alive_roots():
        root._ensure_window()
        root._render()


# Toplevel は独立した surface（別ウィンドウ）。master を閉じると一緒に
# 閉じるが、単体 destroy / close では他ウィンドウに影響しない。
class Toplevel(Tk):
    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)

class Checkbutton(Button):
    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._checked = False

    def req_size(self):
        tw, th = _text_size(str(self.kw.get("text", "")))
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        return (w * _CHAR_W + 34 if w else tw + 34,
                h * _CHAR_H + 10 if h else th + 10)

    def _is_checked(self):
        var = self.kw.get("variable")
        if var is None:
            return self._checked
        return var.get() == self.kw.get("onvalue", 1) or \
            (self.kw.get("onvalue", 1) == 1 and bool(var.get()))

    def invoke(self):
        var = self.kw.get("variable")
        self._checked = not self._is_checked()
        if var is not None:
            var.set(self.kw.get("onvalue", 1) if self._checked
                    else self.kw.get("offvalue", 0))
        self._root()._dirty = True
        return super().invoke()

    def _draw_indicator(self, raster, checked):
        cy = self.y + self.height // 2
        raster.fill_rect(self.x + 5, cy - 7, 14, 14, (255, 255, 255))
        raster.rect_outline(self.x + 5, cy - 7, 14, 14, (120, 120, 120))
        if checked:
            raster.line(self.x + 7, cy, self.x + 11, cy + 5, (0, 0, 0), 2)
            raster.line(self.x + 11, cy + 5, self.x + 17, cy - 5,
                        (0, 0, 0), 2)

    def _draw(self, raster):
        bg = _parse_color(
            self.kw.get("bg", self.kw.get("background")),
            (220, 220, 220) if self._pressed else (240, 240, 240))
        raster.fill_rect(self.x, self.y, self.width, self.height, bg)
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (120, 120, 120))
        self._draw_indicator(raster, self._is_checked())
        text = str(self.kw.get("text", ""))
        if text:
            _tw, th = _text_size(text)
            fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                              (0, 0, 0))
            raster.text(self.x + 24, self.y + (self.height - th) // 2,
                        text, fg)


class Radiobutton(Checkbutton):
    def _is_checked(self):
        var = self.kw.get("variable")
        if var is None:
            return self._checked
        return var.get() == self.kw.get("value", 0)

    def invoke(self):
        var = self.kw.get("variable")
        self._checked = True
        if var is not None:
            var.set(self.kw.get("value", 0))
        self._root()._dirty = True
        return Button.invoke(self)

    def _draw_indicator(self, raster, checked):
        cy = self.y + self.height // 2
        raster.oval(self.x + 5, cy - 7, 14, 14,
                    (255, 255, 255), (120, 120, 120))
        if checked:
            raster.oval(self.x + 9, cy - 3, 6, 6, (0, 0, 0), (0, 0, 0))


class Scale(Widget):
    """スライダー。溝・つまみ・現在値を描画し、ドラッグで値を変える。

    Tk の既定値に合わせる: orient=vertical, length=100, width（溝の
    太さ）=15, sliderlength=30, showvalue=1, resolution=1。
    command は Tk と同じく新しい値を文字列で受け取る。
    """

    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        var = kw.get("variable")
        if var is not None:
            try:
                self._value = float(var.get())
            except (TypeError, ValueError):
                self._value = self._from()
        else:
            self._value = self._from()
        self._value = self._snap(self._value)
        self._dragging = False

    # --- オプション ---
    def _orient(self):
        return HORIZONTAL if str(self.kw.get("orient", VERTICAL)) \
            .startswith("h") else VERTICAL

    def _from(self):
        return float(self.kw.get("from_", self.kw.get("from", 0)))

    def _to(self):
        return float(self.kw.get("to", 100))

    def _resolution(self):
        try:
            return float(self.kw.get("resolution", 1))
        except (TypeError, ValueError):
            return 1.0

    def _length(self):
        return max(int(self.kw.get("length", 0) or 0) or 100, 20)

    def _thickness(self):
        # Tk の width は溝の太さ（主軸と直交する寸法）
        return max(int(self.kw.get("width", 0) or 0) or 15, 5)

    def _slider_length(self):
        return max(int(self.kw.get("sliderlength", 0) or 0) or 30, 8)

    def _show_value(self):
        return str(self.kw.get("showvalue", 1)) not in ("0", "False", "")

    def _tick_interval(self):
        try:
            return float(self.kw.get("tickinterval", 0) or 0)
        except (TypeError, ValueError):
            return 0.0

    def _snap(self, value):
        lo, hi = self._from(), self._to()
        value = _clamp(float(value), min(lo, hi), max(lo, hi))
        resolution = self._resolution()
        if resolution > 0:
            value = lo + round((value - lo) / resolution) * resolution
            value = _clamp(value, min(lo, hi), max(lo, hi))
        return value

    def _format(self, value):
        resolution = self._resolution()
        if resolution >= 1 or float(value).is_integer():
            return str(int(round(value)))
        text = f"{value:.10f}".rstrip("0").rstrip(".")
        return text or "0"

    def req_size(self):
        length = self._length()
        thickness = self._thickness()
        label_h = _CHAR_H + 2 if self.kw.get("label") else 0
        if self._orient() == HORIZONTAL:
            height = thickness + 6 + label_h
            if self._show_value():
                height += _CHAR_H + 2
            if self._tick_interval():
                height += _CHAR_H + 4
            return (length, height)
        width = thickness + 6
        if self._show_value():
            width += _text_size(self._format(self._to()))[0] + 4
        if self._tick_interval():
            width += _text_size(self._format(self._to()))[0] + 6
        return (width, length + label_h)

    # --- 値 ---
    def get(self):
        return self._value

    def set(self, value):
        self._set_value(value, notify=True)

    def _set_value(self, value, notify):
        value = self._snap(value)
        if value == self._value:
            self._root()._dirty = True
            return
        self._value = value
        var = self.kw.get("variable")
        if var is not None:
            var.set(int(value) if float(value).is_integer() else value)
        self._root()._dirty = True
        if notify:
            command = self.kw.get("command")
            if command is not None:
                command(self._format(value))

    def coords(self, value=None):
        """値（省略時は現在値）に対応するつまみ中心の相対座標。"""
        value = self._value if value is None else float(value)
        start, span = self._trough()
        pos = start + self._fraction(value) * span
        if self._orient() == HORIZONTAL:
            return (int(round(pos - self.x)), self.height // 2)
        return (self.width // 2, int(round(pos - self.y)))

    def identify(self, x, y):
        pos = (x + self.x) if self._orient() == HORIZONTAL else (y + self.y)
        start, span = self._trough()
        thumb_pos, thumb_len = self._thumb()
        if thumb_pos <= pos < thumb_pos + thumb_len:
            return "slider"
        if pos < start:
            return "trough1"
        if pos >= start + span:
            return "trough2"
        return "trough1" if pos < thumb_pos else "trough2"

    # --- 形状 ---
    def _fraction(self, value):
        lo, hi = self._from(), self._to()
        if hi == lo:
            return 0.0
        return _clamp((float(value) - lo) / (hi - lo), 0.0, 1.0)

    def _value_at_fraction(self, fraction):
        lo, hi = self._from(), self._to()
        return lo + _clamp(fraction, 0.0, 1.0) * (hi - lo)

    def _trough(self):
        """溝の (主軸開始位置, 長さ)（絶対座標）。つまみ中心の可動域。"""
        slider = self._slider_length()
        if self._orient() == HORIZONTAL:
            start = self.x + slider // 2 + 2
            return (start, max(self.width - slider - 4, 1))
        label_h = _CHAR_H + 2 if self.kw.get("label") else 0
        start = self.y + label_h + slider // 2 + 2
        return (start, max(self.height - label_h - slider - 4, 1))

    def _thumb(self):
        """つまみの (主軸開始位置, 長さ)（絶対座標）。"""
        start, span = self._trough()
        slider = self._slider_length()
        center = start + self._fraction(self._value) * span
        return (int(round(center - slider / 2)), slider)

    def _trough_rect(self):
        """溝の矩形 (x, y, w, h)。"""
        thickness = self._thickness()
        start, span = self._trough()
        slider = self._slider_length()
        if self._orient() == HORIZONTAL:
            top = self.y + (self.height - thickness) // 2
            if self._show_value():
                top = max(top, self.y + _CHAR_H + 4)
            if self._tick_interval():
                top = min(top, self.y + self.height - thickness
                          - _CHAR_H - 6)
            return (start - slider // 2, top, span + slider, thickness)
        left = self.x + 3
        return (left, start - slider // 2, thickness, span + slider)

    def _draw(self, raster):
        bg = _parse_color(self.kw.get("bg", self.kw.get("background")),
                          (240, 240, 240))
        if bg is not None:
            raster.fill_rect(self.x, self.y, self.width, self.height, bg)
        fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                          (0, 0, 0))
        disabled = self.kw.get("state") == DISABLED
        if disabled:
            fg = (140, 140, 140)
        label = self.kw.get("label")
        if label:
            raster.text(self.x + 2, self.y + 1, str(label), fg)
        tx, ty, tw, th = self._trough_rect()
        trough = _parse_color(self.kw.get("troughcolor"), (200, 200, 200))
        raster.fill_rect(tx, ty, tw, th, trough)
        raster.rect_outline(tx, ty, tw, th, (120, 120, 120))
        # 目盛り
        interval = self._tick_interval()
        if interval:
            lo, hi = self._from(), self._to()
            step = interval if hi >= lo else -interval
            value = lo
            guard = 0
            while guard < 200:
                guard += 1
                start, span = self._trough()
                pos = int(round(start + self._fraction(value) * span))
                text = self._format(value)
                text_w, _ = _text_size(text)
                if self._orient() == HORIZONTAL:
                    raster.fill_rect(pos, ty + th + 1, 1, 3, fg)
                    raster.text(_clamp(pos - text_w // 2, self.x,
                                       self.x + self.width - text_w),
                                ty + th + 5, text, fg)
                else:
                    raster.fill_rect(tx + tw + 1, pos, 3, 1, fg)
                    raster.text(tx + tw + 5, pos - _CHAR_H // 2, text, fg)
                if (step > 0 and value >= hi) or \
                        (step < 0 and value <= hi):
                    break
                value += step
        # つまみ
        thumb_pos, thumb_len = self._thumb()
        thumb_bg = _parse_color(
            self.kw.get("activebackground") if self._dragging else None,
            (205, 205, 205) if self._dragging else (225, 225, 225))
        if disabled:
            thumb_bg = (215, 215, 215)
        if self._orient() == HORIZONTAL:
            raster.fill_rect(thumb_pos, ty - 2, thumb_len, th + 4, thumb_bg)
            raster.rect_outline(thumb_pos, ty - 2, thumb_len, th + 4,
                                (100, 100, 100))
            grip_x = thumb_pos + thumb_len // 2
            raster.fill_rect(grip_x - 1, ty + 2, 2, th - 4, (130, 130, 130))
        else:
            raster.fill_rect(tx - 2, thumb_pos, tw + 4, thumb_len, thumb_bg)
            raster.rect_outline(tx - 2, thumb_pos, tw + 4, thumb_len,
                                (100, 100, 100))
            grip_y = thumb_pos + thumb_len // 2
            raster.fill_rect(tx + 2, grip_y - 1, tw - 4, 2, (130, 130, 130))
        # 現在値（つまみに追従）
        if self._show_value():
            text = self._format(self._value)
            text_w, _ = _text_size(text)
            center = thumb_pos + thumb_len // 2
            if self._orient() == HORIZONTAL:
                raster.text(_clamp(center - text_w // 2, self.x,
                                   self.x + self.width - text_w),
                            max(self.y + 1, ty - _CHAR_H - 4), text, fg)
            else:
                raster.text(tx + tw + 5, center - _CHAR_H // 2, text, fg)
        for child in self.children:
            if child._layout is not None and not child._destroyed:
                child._draw(raster)

    # --- 入力 ---
    def _press(self, root, x, y):
        if self.kw.get("state") == DISABLED:
            return False
        pos = x if self._orient() == HORIZONTAL else y
        thumb_pos, thumb_len = self._thumb()
        if thumb_pos <= pos < thumb_pos + thumb_len:
            grab = pos - (thumb_pos + thumb_len / 2)
        else:
            # 溝クリック: その位置へ移動してそのままドラッグ開始
            grab = 0
            self._drag_to(grab, x, y)
        self._dragging = True
        root._drag_scale = (self, grab)
        self._root()._dirty = True
        return True

    def _drag_to(self, grab, x, y):
        if self.kw.get("state") == DISABLED:
            return
        pos = (x if self._orient() == HORIZONTAL else y) - grab
        start, span = self._trough()
        fraction = (pos - start) / span if span else 0.0
        self._set_value(self._value_at_fraction(fraction), notify=True)

    def _key_adjust(self, keysym):
        if self.kw.get("state") == DISABLED:
            return False
        step = self._resolution() or 1
        direction = 1 if self._to() >= self._from() else -1
        if keysym in ("Right", "Down"):
            self._set_value(self._value + step * direction, notify=True)
        elif keysym in ("Left", "Up"):
            self._set_value(self._value - step * direction, notify=True)
        elif keysym == "Home":
            self._set_value(self._from(), notify=True)
        elif keysym == "End":
            self._set_value(self._to(), notify=True)
        elif keysym == "Prior":
            self._set_value(self._value + step * 10 * direction,
                            notify=True)
        elif keysym == "Next":
            self._set_value(self._value - step * 10 * direction,
                            notify=True)
        else:
            return False
        return True


class Text(_Scrollable, Entry):
    _unimplemented_methods = frozenset({
        'compare', 'count', 'debug', 'dump', 'edit_modified',
        'edit_redo', 'edit_reset', 'edit_separator', 'edit_undo',
        'image_cget', 'image_configure', 'image_create', 'image_names',
        'index', 'mark_gravity', 'mark_names', 'mark_next',
        'mark_previous', 'mark_set', 'mark_unset', 'peer_create',
        'replace', 'scan_dragto', 'scan_mark', 'search', 'tag_add',
        'tag_bind', 'tag_cget', 'tag_config', 'tag_configure',
        'tag_delete', 'tag_lower', 'tag_names', 'tag_nextrange',
        'tag_prevrange', 'tag_raise', 'tag_ranges', 'tag_remove',
        'tag_unbind', 'window_cget', 'window_configure',
        'window_create', 'window_names', 'yview_pickplace',
    })
    """複数行テキスト。yview は行単位、xview は文字単位でスクロール。"""

    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._lines = [""]
        self._top = 0       # 表示先頭行 index
        self._left = 0      # 表示先頭文字 index

    def req_size(self):
        # Tk の width/height は文字数/行数
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        return (w * _CHAR_W + 8 if w else 320,
                h * _CHAR_H + 8 if h else 160)

    def _visible_lines(self):
        height = self.height or self.req_size()[1]
        return max(1, (height - 8) // _CHAR_H)

    def _visible_chars(self):
        width = self.width or self.req_size()[0]
        return max(1, (width - 8) // _CHAR_W)

    def _parse_index(self, index):
        """'1.0' / 'end' / 'end-1c' / 'insert' を (行, 列) に。"""
        if index in (END, "end", INSERT, "insert"):
            return (len(self._lines) - 1, len(self._lines[-1]))
        text = str(index)
        if text.startswith("end-") and text.endswith("c"):
            line, col = self._parse_index(END)
            col -= int(text[4:-1] or 0)
            while col < 0 and line > 0:
                line -= 1
                col += len(self._lines[line]) + 1
            return (line, max(col, 0))
        if "." in text:
            line_s, col_s = text.split(".", 1)
            line = _clamp(int(line_s) - 1, 0, len(self._lines) - 1)
            col = _clamp(int(col_s or 0), 0, len(self._lines[line]))
            return (line, col)
        return (0, 0)

    def _offset_of(self, line, col):
        return sum(len(l) + 1 for l in self._lines[:line]) + col

    def get(self, first=None, last=None):
        text = "\n".join(self._lines)
        if first is None:
            return text
        if last is None:
            line, col = self._parse_index(first)
            pos = self._offset_of(line, col)
            return text[pos:pos + 1]
        start = self._offset_of(*self._parse_index(first))
        end = self._offset_of(*self._parse_index(last))
        return text[start:end]

    def insert(self, index, string):
        text = "\n".join(self._lines)
        pos = self._offset_of(*self._parse_index(index))
        text = text[:pos] + str(string) + text[pos:]
        self._lines = text.split("\n")
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll_all()

    def delete(self, first=None, last=None):
        if first is None:
            first, last = "1.0", END
        text = "\n".join(self._lines)
        start = self._offset_of(*self._parse_index(first))
        if last is None:
            end = start + 1
        else:
            end = self._offset_of(*self._parse_index(last))
        text = text[:start] + text[end:]
        self._lines = text.split("\n")
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll_all()

    def _clamp_view(self):
        self._top = int(_clamp_offset(
            self._top, self._visible_lines(), len(self._lines)))
        total_chars = max((len(l) for l in self._lines), default=0)
        self._left = int(_clamp_offset(
            self._left, self._visible_chars(), total_chars))

    def _view(self, axis, args):
        if axis == "y":
            total, visible, offset = len(self._lines), \
                self._visible_lines(), self._top
        else:
            total = max((len(l) for l in self._lines), default=0)
            visible, offset = self._visible_chars(), self._left
        parsed = _parse_view_args(args)
        if parsed is None:
            return _view_fractions(offset, visible, total)
        if parsed[0] == "moveto":
            offset = int(round(parsed[1] * total))
        else:
            offset += parsed[1] * (visible if parsed[2] == "pages" else 1)
        offset = int(_clamp_offset(offset, visible, total))
        if axis == "y":
            self._top = offset
        else:
            self._left = offset
        self._root()._dirty = True
        self._notify_scroll(axis)
        return None

    def xview(self, *args):
        return self._view("x", args)

    def yview(self, *args):
        return self._view("y", args)

    def see(self, index):
        line, _ = self._parse_index(index)
        if line < self._top:
            self._top = line
        elif line >= self._top + self._visible_lines():
            self._top = line - self._visible_lines() + 1
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll("y")

    def _key_scroll(self, keysym):
        if keysym in ("Prior", "Next"):
            self.yview("scroll", -1 if keysym == "Prior" else 1, "pages")
            return True
        if keysym in ("Up", "Down"):
            self.yview("scroll", -1 if keysym == "Up" else 1, "units")
            return True
        return False

    def _draw(self, raster):
        raster.fill_rect(self.x, self.y, self.width, self.height,
                         (255, 255, 255))
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (120, 120, 120))
        self._clamp_view()
        fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                          (0, 0, 0))
        clip = raster.set_clip(self.x + 1, self.y + 1,
                               self.width - 2, self.height - 2)
        visible = self._lines[self._top:self._top + self._visible_lines()]
        for i, line in enumerate(visible):
            raster.text(self.x + 4 - self._left * _CHAR_W,
                        self.y + 4 + i * _CHAR_H, line, fg)
        raster.restore_clip(clip)


class Listbox(_Scrollable, Widget):
    _unimplemented_methods = frozenset({
        'bbox', 'itemcget', 'itemconfig', 'scan_dragto', 'scan_mark',
        'selection_anchor',
    })
    """リスト。yview は行単位、xview は文字単位。クリックで選択。"""

    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._items = []
        self._selection = None
        self._active = None
        self._top = 0
        self._left = 0

    def _visible_lines(self):
        height = self.height or self.req_size()[1]
        return max(1, (height - 8) // _CHAR_H)

    def _visible_chars(self):
        width = self.width or self.req_size()[0]
        return max(1, (width - 8) // _CHAR_W)

    def _index(self, index):
        if index in (END, "end"):
            return len(self._items) - 1
        if index in (ACTIVE, "active"):
            return self._active if self._active is not None else 0
        if index in (ANCHOR, "anchor"):
            return self._selection if self._selection is not None else 0
        return int(index)

    def insert(self, index, *items):
        if index in (END, "end"):
            self._items.extend(str(item) for item in items)
        else:
            at = int(index)
            for offset, item in enumerate(items):
                self._items.insert(at + offset, str(item))
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll_all()

    def delete(self, first, last=None):
        start = self._index(first)
        end = start if last is None else self._index(last)
        del self._items[start:end + 1]
        if self._selection is not None and \
                self._selection >= len(self._items):
            self._selection = None
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll_all()

    def get(self, first, last=None):
        if last is None:
            return self._items[self._index(first)]
        start, end = self._index(first), self._index(last)
        return tuple(self._items[start:end + 1])

    def size(self):
        return len(self._items)

    def curselection(self):
        return () if self._selection is None else (self._selection,)

    def selection_set(self, first, last=None):
        self._selection = self._index(first)
        self._active = self._selection
        self._root()._dirty = True

    def selection_clear(self, first=None, last=None):
        self._selection = None
        self._root()._dirty = True

    def selection_includes(self, index):
        return self._selection == self._index(index)

    def activate(self, index):
        self._active = self._index(index)
        self._root()._dirty = True

    def nearest(self, y):
        index = self._top + (int(y) - 4) // _CHAR_H
        return int(_clamp(index, 0, max(len(self._items) - 1, 0)))

    def see(self, index):
        at = self._index(index)
        if at < self._top:
            self._top = at
        elif at >= self._top + self._visible_lines():
            self._top = at - self._visible_lines() + 1
        self._clamp_view()
        self._root()._dirty = True
        self._notify_scroll("y")

    def _click_select(self, x, y):
        index = self._top + (y - self.y - 4) // _CHAR_H
        if 0 <= index < len(self._items):
            self._selection = index
            self._active = index
            self._root()._dirty = True
            self._fire("<<ListboxSelect>>",
                       Event(self, x - self.x, y - self.y,
                             type="ListboxSelect"))

    def _clamp_view(self):
        self._top = int(_clamp_offset(
            self._top, self._visible_lines(), len(self._items)))
        total_chars = max((len(i) for i in self._items), default=0)
        self._left = int(_clamp_offset(
            self._left, self._visible_chars(), total_chars))

    def _view(self, axis, args):
        if axis == "y":
            total, visible, offset = len(self._items), \
                self._visible_lines(), self._top
        else:
            total = max((len(i) for i in self._items), default=0)
            visible, offset = self._visible_chars(), self._left
        parsed = _parse_view_args(args)
        if parsed is None:
            return _view_fractions(offset, visible, total)
        if parsed[0] == "moveto":
            offset = int(round(parsed[1] * total))
        else:
            offset += parsed[1] * (visible if parsed[2] == "pages" else 1)
        offset = int(_clamp_offset(offset, visible, total))
        if axis == "y":
            self._top = offset
        else:
            self._left = offset
        self._root()._dirty = True
        self._notify_scroll(axis)
        return None

    def xview(self, *args):
        return self._view("x", args)

    def yview(self, *args):
        return self._view("y", args)

    def _key_scroll(self, keysym):
        if keysym in ("Up", "Down"):
            step = -1 if keysym == "Up" else 1
            current = self._active if self._active is not None else 0
            at = int(_clamp(current + step, 0,
                            max(len(self._items) - 1, 0)))
            self.selection_set(at)
            self.see(at)
            return True
        if keysym in ("Prior", "Next"):
            self.yview("scroll", -1 if keysym == "Prior" else 1, "pages")
            return True
        return False

    def req_size(self):
        # Tk の width/height は文字数/行数
        w = int(self.kw.get("width", 0) or 0)
        h = int(self.kw.get("height", 0) or 0)
        return (w * _CHAR_W + 8 if w else 160,
                h * _CHAR_H + 8 if h else 120)

    def _draw(self, raster):
        raster.fill_rect(self.x, self.y, self.width, self.height,
                         (255, 255, 255))
        raster.rect_outline(self.x, self.y, self.width, self.height,
                            (120, 120, 120))
        self._clamp_view()
        fg = _parse_color(self.kw.get("fg", self.kw.get("foreground")),
                          (0, 0, 0))
        clip = raster.set_clip(self.x + 1, self.y + 1,
                               self.width - 2, self.height - 2)
        visible = self._items[self._top:self._top + self._visible_lines()]
        for i, item in enumerate(visible):
            index = self._top + i
            row_y = self.y + 4 + i * _CHAR_H
            color = fg
            if index == self._selection:
                raster.fill_rect(self.x + 1, row_y - 1, self.width - 2,
                                 _CHAR_H, (50, 110, 200))
                color = (255, 255, 255)
            raster.text(self.x + 4 - self._left * _CHAR_W, row_y,
                        item, color)
        raster.restore_clip(clip)

class Messagebox:
    @staticmethod
    def showinfo(title=None, message=None, **kw):
        print(f"[messagebox] {title}: {message}")
        return "ok"

    showwarning = showinfo
    showerror = showinfo

    @staticmethod
    def askyesno(title=None, message=None, **kw):
        print(f"[messagebox] {title}: {message}")
        return True


messagebox = Messagebox


class PhotoImage(_UnimplementedFallback):
    _unimplemented_methods = frozenset({
        'blank', 'cget', 'configure', 'copy', 'data', 'get', 'read',
        'redither', 'transparency_get', 'transparency_set', 'write',
    })

    """PPM/PGM/PNG 最小デコーダ付き画像。data=（base64）/ file= 対応。"""

    def __init__(self, master=None, data=None, file=None, width=None,
                 height=None, **kw):
        if data is not None:
            raw = _base64.b64decode(data) if isinstance(data, str) \
                else bytes(data)
            self._w, self._h, self._rgba = _decode_image(raw)
        elif file is not None:
            with open(file, "rb") as f:
                self._w, self._h, self._rgba = _decode_image(f.read())
        else:
            self._w, self._h = int(width or 0), int(height or 0)
            self._rgba = bytearray(self._w * self._h * 4)

    def width(self):
        return self._w

    def height(self):
        return self._h

    def _scaled(self, fx, fy, divide=False):
        out = PhotoImage.__new__(PhotoImage)
        if divide:
            out._w, out._h = max(self._w // fx, 1), max(self._h // fy, 1)
        else:
            out._w, out._h = self._w * fx, self._h * fy
        out._rgba = bytearray(out._w * out._h * 4)
        for y in range(out._h):
            sy = y // fy if not divide else y * fy
            for x in range(out._w):
                sx = x // fx if not divide else x * fx
                i = (sy * self._w + sx) * 4
                j = (y * out._w + x) * 4
                out._rgba[j:j + 4] = self._rgba[i:i + 4]
        return out

    def zoom(self, x, y=None):
        return self._scaled(int(x), int(y or x))

    def subsample(self, x, y=None):
        return self._scaled(int(x), int(y or x), divide=True)

    def put(self, data, to=None):
        # "#rrggbb" 単色を全体または to=(x,y) 1px へ
        color = _parse_color(data)
        if color is None:
            return
        r, g, b = color
        if to is None:
            self._rgba[:] = bytes((r, g, b, 255)) * (self._w * self._h)
        else:
            x, y = int(to[0]), int(to[1])
            i = (y * self._w + x) * 4
            self._rgba[i:i + 4] = bytes((r, g, b, 255))


def _decode_image(raw):
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return _decode_png(raw)
    # PPM/PGM（P6/P5 binary, P3/P2 ascii）
    parts = []
    i = 0
    while len(parts) < 4:
        while i < len(raw) and raw[i:i + 1].isspace():
            i += 1
        if raw[i:i + 1] == b"#":
            while i < len(raw) and raw[i:i + 1] not in b"\r\n":
                i += 1
            continue
        j = i
        while j < len(raw) and not raw[j:j + 1].isspace():
            j += 1
        parts.append(raw[i:j])
        i = j
    magic = parts[0]
    width, height, maxval = int(parts[1]), int(parts[2]), int(parts[3])
    channels = 3 if magic in (b"P6", b"P3") else 1
    if magic in (b"P6", b"P5"):
        i += 1  # ヘッダ直後の空白1つ
        data = raw[i:i + width * height * channels]
    else:
        data = bytes(int(v) for v in raw[i:].split())
    rgba = bytearray(width * height * 4)
    for px in range(width * height):
        if channels == 3:
            r, g, b = data[px * 3:px * 3 + 3]
        else:
            r = g = b = data[px]
        if maxval != 255:
            r, g, b = (v * 255 // maxval for v in (r, g, b))
        rgba[px * 4:px * 4 + 4] = bytes((r, g, b, 255))
    return width, height, rgba


def _decode_png(raw):
    import struct
    import zlib
    pos = 8
    width = height = bit_depth = color_type = None
    palette = None
    trns = None
    idat = bytearray()
    while pos < len(raw):
        length = struct.unpack(">I", raw[pos:pos + 4])[0]
        ctype = raw[pos + 4:pos + 8]
        chunk = raw[pos + 8:pos + 8 + length]
        if ctype == b"IHDR":
            width, height, bit_depth, color_type = \
                struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"PLTE":
            palette = chunk
        elif ctype == b"tRNS":
            trns = chunk
        elif ctype == b"IDAT":
            idat += chunk
        elif ctype == b"IEND":
            break
        pos += 12 + length
    if bit_depth != 8:
        raise ValueError(f"PhotoImage: PNG bit depth {bit_depth} unsupported")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    stride = width * channels
    data = zlib.decompress(bytes(idat))
    rows = []
    prev = bytearray(stride)
    p = 0
    for _y in range(height):
        filt = data[p]
        p += 1
        row = bytearray(data[p:p + stride])
        p += stride
        for i in range(stride):
            a = row[i - channels] if i >= channels else 0
            b = prev[i]
            c = prev[i - channels] if i >= channels else 0
            if filt == 1:
                row[i] = (row[i] + a) & 0xFF
            elif filt == 2:
                row[i] = (row[i] + b) & 0xFF
            elif filt == 3:
                row[i] = (row[i] + (a + b) // 2) & 0xFF
            elif filt == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pred = a if pa <= pb and pa <= pc else \
                    b if pb <= pc else c
                row[i] = (row[i] + pred) & 0xFF
        rows.append(row)
        prev = row
    rgba = bytearray(width * height * 4)
    for y, row in enumerate(rows):
        for x in range(width):
            i = x * channels
            j = (y * width + x) * 4
            if color_type == 6:
                rgba[j:j + 4] = row[i:i + 4]
            elif color_type == 2:
                rgba[j:j + 4] = bytes((row[i], row[i + 1], row[i + 2], 255))
            elif color_type == 0:
                rgba[j:j + 4] = bytes((row[i], row[i], row[i], 255))
            elif color_type == 4:
                rgba[j:j + 4] = bytes((row[i], row[i], row[i], row[i + 1]))
            elif color_type == 3:
                idx = row[i]
                r, g, b = palette[idx * 3:idx * 3 + 3]
                a = trns[idx] if trns and idx < len(trns) else 255
                rgba[j:j + 4] = bytes((r, g, b, a))
    return width, height, rgba


class Menu(Widget):
    _unimplemented_methods = frozenset({
        'add', 'clone', 'entrycget', 'index', 'insert_cascade',
        'insert_checkbutton', 'insert_command', 'insert_radiobutton',
        'insert_separator', 'invoke', 'post', 'type', 'unpost',
        'xposition', 'yposition',
    })
    """メニューバー＋多段ドロップダウン。root.config(menu=...) で付ける。

    開いている経路は root._menu_path（[バー項目, 段1項目, 段2項目, ...]）
    が保持し、cascade 項目をクリック/ホバーすると次の段が右に開く。
    """

    def __init__(self, master=None, **kw):
        super().__init__(master, **kw)
        self._items = []  # {label, command, menu, type, variable, value}

    def add_command(self, label="", command=None, **kw):
        self._items.append({
            "label": str(kw.get("label", label)),
            "command": kw.get("command", command),
            "menu": None, "type": "command",
            "variable": None, "value": None})

    def add_cascade(self, label="", menu=None, **kw):
        self._items.append({
            "label": str(kw.get("label", label)), "command": None,
            "menu": kw.get("menu", menu), "type": "cascade",
            "variable": None, "value": None})

    def add_separator(self, **kw):
        self._items.append({"label": "", "command": None, "menu": None,
                            "type": "separator", "variable": None,
                            "value": None})

    def add_checkbutton(self, label="", variable=None, command=None, **kw):
        variable = kw.get("variable", variable)
        command = kw.get("command", command)

        def toggle():
            if variable is not None:
                variable.set(0 if variable.get() else 1)
            if command is not None:
                command()
        self._items.append({
            "label": str(kw.get("label", label)), "command": toggle,
            "menu": None, "type": "checkbutton",
            "variable": variable, "value": None})

    def add_radiobutton(self, label="", variable=None, value=None,
                        command=None, **kw):
        variable = kw.get("variable", variable)
        value = kw.get("value", value)
        command = kw.get("command", command)

        def select():
            if variable is not None:
                variable.set(value)
            if command is not None:
                command()
        self._items.append({
            "label": str(kw.get("label", label)), "command": select,
            "menu": None, "type": "radiobutton",
            "variable": variable, "value": value})

    def delete(self, first, last=None):
        start = len(self._items) - 1 if first in (END, "end") \
            else int(first)
        end = start if last is None else (
            len(self._items) - 1 if last in (END, "end") else int(last))
        del self._items[start:end + 1]

    def entryconfig(self, index, **kw):
        at = len(self._items) - 1 if index in (END, "end") else int(index)
        item = self._items[at]
        for key in ("label", "command", "menu"):
            if key in kw:
                item[key] = str(kw[key]) if key == "label" else kw[key]
                if key == "menu" and kw[key] is not None:
                    item["type"] = "cascade"

    entryconfigure = entryconfig

    def _bar_rects(self):
        rects = []
        x = 0
        for item in self._items:
            w = _text_size(item["label"])[0] + 16
            rects.append((x, w))
            x += w
        return rects

    @staticmethod
    def _item_h(item):
        return 8 if item["type"] == "separator" else 22

    def _dropdown_size(self):
        w = max((_text_size(i["label"])[0] for i in self._items),
                default=0) + 40
        h = sum(self._item_h(i) for i in self._items) + 2
        return w, h

    def _open_levels(self, path, root_width, root_height):
        """経路に沿って開く各段の (menu, x, y, w, h) を返す。"""
        if not path or path[0] >= len(self._items):
            return []
        menu = self._items[path[0]]["menu"]
        if menu is None:
            return []
        levels = []
        mx, my = self._bar_rects()[path[0]][0], 22
        depth = 0
        while menu is not None:
            w, h = menu._dropdown_size()
            mx = int(_clamp(mx, 0, max(0, root_width - w)))
            if my + h > root_height and h < root_height:
                my = max(22, root_height - h)
            levels.append((menu, mx, my, w, h))
            if depth + 1 >= len(path):
                break
            index = path[depth + 1]
            if index >= len(menu._items):
                break
            item = menu._items[index]
            if item["menu"] is None:
                break
            item_y = my + 1 + sum(
                self._item_h(i) for i in menu._items[:index])
            next_w = item["menu"]._dropdown_size()[0]
            nx = mx + w - 2
            if nx + next_w > root_width and mx - next_w + 2 >= 0:
                nx = mx - next_w + 2  # 右端では左へ開く
            menu, mx, my = item["menu"], nx, max(22, item_y - 1)
            depth += 1
        return levels

    def _draw_bar(self, raster, width, path):
        if path is None:
            path = []
        elif isinstance(path, int):
            path = [path]
        raster.fill_rect(0, 0, width, 22, (230, 230, 230))
        raster.fill_rect(0, 21, width, 1, (160, 160, 160))
        for i, (item, (x, w)) in enumerate(
                zip(self._items, self._bar_rects())):
            if path and i == path[0]:
                raster.fill_rect(x, 0, w, 22, (200, 215, 240))
            raster.text(x + 8, 3, item["label"], (0, 0, 0))
        levels = self._open_levels(path, width, raster.height)
        for depth, (menu, x, y, w, h) in enumerate(levels):
            selected = path[depth + 1] if depth + 1 < len(path) else None
            menu._draw_dropdown(raster, x, y, selected)

    def _draw_dropdown(self, raster, x, y, selected=None):
        w, h = self._dropdown_size()
        raster.fill_rect(x, y, w, h, (245, 245, 245))
        raster.rect_outline(x, y, w, h, (120, 120, 120))
        cy = y + 1
        for i, item in enumerate(self._items):
            ih = self._item_h(item)
            if i == selected:
                raster.fill_rect(x + 1, cy, w - 2, ih, (200, 215, 240))
            if item["type"] == "separator":
                raster.fill_rect(x + 4, cy + 3, w - 8, 1, (180, 180, 180))
            else:
                variable = item.get("variable")
                checked = variable is not None and (
                    bool(variable.get()) if item["type"] == "checkbutton"
                    else variable.get() == item.get("value"))
                if checked:
                    raster.line(x + 4, cy + 11, x + 7, cy + 15,
                                (0, 0, 0), 2)
                    raster.line(x + 7, cy + 15, x + 12, cy + 6,
                                (0, 0, 0), 2)
                raster.text(x + 16, cy + 3, item["label"], (0, 0, 0))
                if item["type"] == "cascade":
                    raster.text(x + w - 14, cy + 3, ">", (0, 0, 0))
            cy += ih

    def _item_at(self, menu, y, top):
        cy = top + 1
        for i, item in enumerate(menu._items):
            ih = self._item_h(item)
            if cy <= y < cy + ih:
                return i, item
            cy += ih
        return None, None

    def _click(self, root, x, y):
        """メニュー領域のクリックを処理したら True。"""
        if y < 22:
            for i, (rx, w) in enumerate(self._bar_rects()):
                if rx <= x < rx + w:
                    item = self._items[i]
                    if item["menu"] is not None:
                        root._set_menu_path(
                            [] if root._menu_path[:1] == [i] else [i])
                    elif item["command"] is not None:
                        root._set_menu_path([])
                        item["command"]()
                    return True
            root._set_menu_path([])
            return True
        path = root._menu_path
        if path:
            levels = self._open_levels(path, root.width, root.height)
            for depth in range(len(levels) - 1, -1, -1):
                menu, mx, my, w, h = levels[depth]
                if mx <= x < mx + w and my <= y < my + h:
                    index, item = self._item_at(menu, y, my)
                    if item is None or item["type"] == "separator":
                        return True
                    if item["menu"] is not None:
                        root._set_menu_path(path[:depth + 1] + [index])
                        return True
                    root._set_menu_path([])
                    if item["command"] is not None:
                        item["command"]()
                    return True
            root._set_menu_path([])
            return False  # 外側クリックは通常配送へ
        return False

    def _hover(self, root, x, y):
        """開いているメニュー上で cascade をホバー展開する。変化したら True。"""
        path = root._menu_path
        if not path:
            return False
        if y < 22:
            for i, (rx, w) in enumerate(self._bar_rects()):
                if rx <= x < rx + w and i != path[0] and \
                        self._items[i]["menu"] is not None:
                    root._set_menu_path([i])
                    return True
            return False
        levels = self._open_levels(path, root.width, root.height)
        for depth in range(len(levels) - 1, -1, -1):
            menu, mx, my, w, h = levels[depth]
            if mx <= x < mx + w and my <= y < my + h:
                index, item = self._item_at(menu, y, my)
                if item is None or item["type"] == "separator":
                    return False
                if item["menu"] is not None:
                    new_path = path[:depth + 1] + [index]
                else:
                    new_path = path[:depth + 1]
                if new_path != path:
                    root._set_menu_path(new_path)
                    return True
                return False
        return False

class _TtkStyle(_UnimplementedFallback):
    _unimplemented_methods = frozenset({
        'element_create', 'element_names', 'element_options', 'layout',
        'lookup', 'map', 'theme_names', 'theme_settings',
    })

    def __init__(self, master=None):
        self._styles = {}

    def configure(self, style, **kw):
        self._styles[style] = kw

    def theme_use(self, theme=None):
        return "default"


class _Ttk(_UnimplementedFallback):
    _unimplemented_owner = 'tkinter.ttk'
    _unimplemented_methods = frozenset({
        'LabeledScale', 'Menubutton', 'Notebook', 'OptionMenu',
        'Panedwindow', 'Progressbar', 'Separator', 'Sizegrip',
        'Spinbox', 'Treeview',
    })
    """ttk 最小（Button/Label/Entry/Frame/Checkbutton/Combobox/Scrollbar）。"""

    Style = _TtkStyle

    class Frame(Frame):
        pass

    class Label(Label):
        pass

    class Button(Button):
        pass

    class Entry(Entry):
        pass

    class Checkbutton(Checkbutton):
        pass

    class Radiobutton(Radiobutton):
        pass

    class Scrollbar(Scrollbar):
        pass

    class Combobox(Entry):
        def __init__(self, master=None, values=(), **kw):
            super().__init__(master, **kw)
            self._values = list(values)
            if self._values:
                self._text = str(self._values[0])

        def current(self, index=None):
            if index is None:
                try:
                    return self._values.index(self._text)
                except ValueError:
                    return -1
            self._text = str(self._values[index])
            self._root()._dirty = True

        def _draw(self, raster):
            super()._draw(raster)
            # 右端に ▼ 相当の三角
            cx = self.x + self.width - 12
            cy = self.y + self.height // 2
            for i in range(5):
                raster.fill_rect(cx + i, cy - 2 + i, 10 - 2 * i, 1,
                                 (0, 0, 0))


ttk = _Ttk()

# 実在するが未実装のモジュール属性。クラスは代替クラス、関数は警告
# 関数で応答する。それ以外は AttributeError（hasattr 対策）。
_UNIMPLEMENTED_CLASSES = frozenset({
    'BitmapImage', 'LabelFrame', 'Menubutton', 'OptionMenu',
    'PanedWindow', 'Spinbox', 'TclError', 'Variable',
})
_UNIMPLEMENTED_FUNCS = frozenset({
    'createfilehandler', 'deletefilehandler', 'mainloop',
})


def __getattr__(name):
    return _module_unimplemented(
        __name__, _UNIMPLEMENTED_FUNCS, name,
        classes=_UNIMPLEMENTED_CLASSES)
