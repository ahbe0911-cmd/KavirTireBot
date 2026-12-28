import json
import tempfile
import unittest
from pathlib import Path
from bot import Store, normalize_size, parse_feed, status_text, Config, Bot

class FakeTelegram:
    def __init__(self):
        self.sent=[]
    def send(self,chat,text,keyboard=None):
        self.sent.append((chat,text,keyboard))
    def call(self,*args,**kwargs):
        return {}

def message(user,text):
    return {"message":{"from":{"id":user},"chat":{"id":user,"type":"private"},"text":text}}

class TestBot(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.db=Store(Path(self.tmp.name)/"test.sqlite")
        self.api=FakeTelegram()
        self.bot=Bot(self.api,self.db,Config({1},{2}))
    def tearDown(self):
        self.tmp.cleanup()
    def test_persian_digits(self):
        self.assertEqual(normalize_size("۱۸۵/۶۵r۱۴"),"185/65R14")
    def test_bad_size(self):
        with self.assertRaises(ValueError):
            normalize_size("invalid")
    def test_feed_validation(self):
        value={"products":[{"size":"۱۸۵/۶۵R۱۴","status":"available","price_toman":"۲,۵۰۰,۰۰۰"}]}
        self.assertEqual(parse_feed(json.dumps(value)),[("185/65R14","available",2500000)])
        value["products"][0]["status"]="unexpected"
        with self.assertRaises(ValueError): parse_feed(json.dumps(value))
    def test_no_false_stock(self):
        self.assertIn("بررسی نشده",status_text("185/65R14",{}))
    def test_outbox_dedup(self):
        size="185/65R14"
        self.db.watch(2,size)
        self.db.update_many([(size,"available",100)],"test",100)
        self.db.update_many([(size,"available",100)],"test",110)
        self.assertEqual(len(self.db.due(120)),1)
        self.db.update_many([(size,"unavailable",None)],"test",125)
        self.assertEqual(len(self.db.due(126)),0)
        self.db.update_many([(size,"available",100)],"test",130)
        self.assertEqual(len(self.db.due(131)),1)
    def test_stale_status(self):
        self.db.update_many([("185/65R14","available",100)],"test",100)
        self.assertIn("قدیمی",status_text("185/65R14",self.db.stocks(),4000))
    def test_auth(self):
        self.bot.on_update(message(3,"/set 185/65R14 available 1000"))
        self.assertEqual(self.db.stocks(),{})
        self.bot.on_update(message(2,"/set 185/65R14 available 1000"))
        self.assertEqual(self.db.stocks(),{})
    def test_admin_and_subscriber(self):
        self.bot.on_update(message(2,"/watch 185/65R14"))
        self.bot.on_update(message(1,"/set 185/65R14 available 1000"))
        self.assertEqual(self.db.watches(2),["185/65R14"])
        self.assertEqual(self.db.stocks()["185/65R14"]["price"],1000)
        self.assertEqual(len(self.db.due()),1)
        self.bot.on_update(message(2,"/forget"))
        self.assertEqual(self.db.watches(2),[])
        self.assertEqual(self.db.due(),[])
    def test_persistent_store(self):
        self.db.watch(2,"185/65R14")
        reopened=Store(self.db.path)
        self.assertEqual(reopened.watches(2),["185/65R14"])
if __name__=="__main__":
    unittest.main()
